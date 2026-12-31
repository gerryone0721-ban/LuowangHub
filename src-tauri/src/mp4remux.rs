//! 纯 Rust 的 HLS→MP4 处理（不依赖 ffmpeg / 外部库）：
//! - TS 流（H.264 + AAC ADTS）：解复用后重封装为标准 MP4（ftyp + moov + mdat）
//! - fMP4 HLS：由调用方直接拼接 init(#EXT-X-MAP) + 分片，本身就是合法的 fragmented MP4
#![allow(dead_code)]

use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::Path;

const AAC_RATES: [u32; 13] = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

// ---------------------------------------------------------------------------
// 对外入口
// ---------------------------------------------------------------------------

/// 把 TS 文件重封装为 MP4，成功返回 MP4 字节数。
pub fn remux_ts_to_mp4(input: &Path, output: &Path) -> Result<u64, String> {
    let file = File::open(input).map_err(|e| format!("打开临时文件失败：{e}"))?;
    let mut rd = BufReader::with_capacity(188 * 1024, file);
    let mut demux = Demux::default();
    let mut pkt = [0u8; 188];
    loop {
        match rd.read_exact(&mut pkt) {
            Ok(()) => demux.feed(&pkt),
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(format!("读取临时文件失败：{e}")),
        }
    }
    demux.finish_video();
    demux.finish_audio();

    if demux.video_pid.is_some() && demux.video_type != 0x1b {
        return Err(format!("视频编码 0x{:02X}（如 H.265）暂不支持转为 MP4", demux.video_type));
    }
    if demux.audio_pid.is_some() && demux.audio_type != 0x0f {
        return Err(format!("音频编码 0x{:02X} 暂不支持转为 MP4", demux.audio_type));
    }
    if demux.video.is_empty() {
        return Err("未找到 H.264 视频流".into());
    }
    if demux.sps.is_empty() || demux.pps.is_empty() {
        return Err("缺少 H.264 参数集（SPS/PPS）".into());
    }
    let (width, height) = parse_sps_dimensions(&demux.sps).ok_or_else(|| "解析 H.264 SPS 失败".to_string())?;

    // ---------- 视频轨 ----------
    let vbase = demux.video[0].dts;
    let vn = demux.video.len();
    let mut vsamples: Vec<Vec<u8>> = Vec::with_capacity(vn);
    let mut vsizes: Vec<u32> = Vec::with_capacity(vn);
    let mut vstts: Vec<(u32, u32)> = Vec::new();
    let mut vctts: Vec<(u32, u32)> = Vec::new();
    let mut vsyncs: Vec<u32> = Vec::new();
    let mut has_ctts = false;
    let mut last_delta: u64 = 3000;
    {
        // 先算各帧 DTS 相对值与帧时长
        let mut dts_rel: Vec<u64> = Vec::with_capacity(vn);
        for s in &demux.video { dts_rel.push(s.dts.saturating_sub(vbase)); }
        let mut deltas: Vec<u64> = Vec::with_capacity(vn);
        for i in 0..vn {
            let d = if i + 1 < vn {
                dts_rel[i + 1].saturating_sub(dts_rel[i]).max(1)
            } else {
                last_delta
            };
            deltas.push(d);
        }
        if vn >= 2 {
            last_delta = dts_rel[vn - 1].saturating_sub(dts_rel[vn - 2]).max(1);
            let last = deltas.len() - 1;
            deltas[last] = last_delta;
        }
        for i in 0..vn {
            let s = &demux.video[i];
            vsizes.push(s.data.len() as u32);
            vsamples.push(s.data.clone());
            push_run(&mut vstts, deltas[i] as u32);
            let ctt = s.pts.saturating_sub(s.dts).min(u32::MAX as u64) as u32;
            if ctt > 0 { has_ctts = true; }
            push_run(&mut vctts, ctt);
            if s.key { vsyncs.push(i as u32 + 1); }
        }
        if vsyncs.is_empty() || vsyncs[0] != 1 { vsyncs.insert(0, 1); }
    }
    let vduration: u64 = {
        let last_rel = demux.video[vn - 1].dts.saturating_sub(vbase);
        last_rel + last_delta
    };
    let avcc = build_avcc(&demux.sps, &demux.pps);
    let ventry = avc1_entry(&avcc, width, height);

    // ---------- 音频轨 ----------
    let mut atrack: Option<Track> = None;
    let mut abase90: Option<u64> = None;
    if !demux.audio.is_empty() {
        let info = demux.aac_info.ok_or_else(|| "音频缺少 ADTS 信息".to_string())?;
        if info.sf_index > 12 { return Err("不支持的 AAC 采样率".into()); }
        let sr = info.sample_rate.max(1);
        let an = demux.audio.len();
        abase90 = Some(demux.audio[0].pts);
        let mut asizes: Vec<u32> = Vec::with_capacity(an);
        let mut asamples: Vec<Vec<u8>> = Vec::with_capacity(an);
        for f in &demux.audio {
            asizes.push(f.data.len() as u32);
            asamples.push(f.data.clone());
        }
        let sample_delta = if info.object_type == 5 { 2048u32 } else { 1024u32 };
        let channels = if info.channels == 0 { 2 } else { info.channels };
        let asc = [
            ((info.object_type & 0x1f) << 3) | ((info.sf_index >> 1) & 0x07),
            ((info.sf_index & 0x01) << 7) | ((channels & 0x0f) << 3),
        ];
        let aentry = mp4a_entry(sr, channels as u16, &asc);
        let adur = an as u64 * sample_delta as u64;
        atrack = Some(Track {
            is_video: false, timescale: sr, duration: adur, offset_ms: 0,
            sizes: asizes, stts: vec![(an as u32, sample_delta)], ctts: Vec::new(), syncs: Vec::new(),
            width: 0, height: 0, sample_entry: aentry, samples: asamples, data_size: 0,
        });
    }

    // ---------- 时间轴对齐 ----------
    let base90 = match abase90.map(|a| a.min(vbase)) { Some(b) => b, None => vbase };
    let v_offset_ms = (((vbase.saturating_sub(base90)) as u128 * 1000) / 90000) as u32;
    let v_dur_ms = ((vduration as u128 * 1000) / 90000) as u32;

    let mut vtrack = Track {
        is_video: true, timescale: 90000, duration: vduration, offset_ms: v_offset_ms,
        sizes: vsizes, stts: vstts, ctts: if has_ctts { vctts } else { Vec::new() }, syncs: vsyncs,
        width: width as u32, height: height as u32, sample_entry: ventry,
        samples: vsamples, data_size: 0,
    };
    let mut tracks: Vec<Track> = Vec::new();
    let mut movie_dur: u32 = v_offset_ms + v_dur_ms;
    if let Some(mut a) = atrack.take() {
        if let Some(a0) = abase90 {
            a.offset_ms = (((a0.saturating_sub(base90)) as u128 * 1000) / 90000) as u32;
        }
        let a_dur_ms = ((a.duration as u128 * 1000) / a.timescale as u128) as u32;
        movie_dur = movie_dur.max(a.offset_ms + a_dur_ms);
        tracks.push(a);
    }
    // 视频轨放前面（便于默认首轨为画面）
    tracks.insert(0, vtrack);
    for t in tracks.iter_mut() { t.data_size = t.sizes.iter().map(|s| *s as u64).sum(); }

    write_mp4(output, &tracks, movie_dur)
}

/// 把多个文件（init + 分片，或 TS 整体）按顺序拼接写入 output，返回写入字节数。
pub fn concat_files(inputs: &[std::path::PathBuf], output: &Path) -> Result<u64, String> {
    let mut out = BufWriter::new(File::create(output).map_err(|e| format!("创建文件失败：{e}"))?);
    let mut total = 0u64;
    let mut buf = vec![0u8; 256 * 1024];
    for p in inputs {
        let mut f = File::open(p).map_err(|e| format!("打开分片失败：{e}"))?;
        loop {
            let n = f.read(&mut buf).map_err(|e| format!("读取分片失败：{e}"))?;
            if n == 0 { break; }
            out.write_all(&buf[..n]).map_err(|e| format!("写入失败：{e}"))?;
            total += n as u64;
        }
    }
    out.flush().map_err(|e| format!("写入失败：{e}"))?;
    Ok(total)
}

// ---------------------------------------------------------------------------
// TS 解复用
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Demux {
    pmt_pid: Option<u16>,
    video_pid: Option<u16>,
    video_type: u8,
    audio_pid: Option<u16>,
    audio_type: u8,
    vbuf: Vec<u8>,
    v_active: bool,
    abuf: Vec<u8>,
    a_active: bool,
    sps: Vec<u8>,
    pps: Vec<Vec<u8>>,
    video: Vec<VideoAU>,
    audio: Vec<AacFrame>,
    aac_info: Option<AacInfo>,
    last_v_dts: Option<u64>,
    last_v_delta: u64,
    last_a_pts: Option<u64>,
}

struct VideoAU { pts: u64, dts: u64, data: Vec<u8>, key: bool }
struct AacFrame { pts: u64, data: Vec<u8> }
#[derive(Clone, Copy)]
struct AacInfo { object_type: u8, sf_index: u8, channels: u8, sample_rate: u32 }

impl Demux {
    fn feed(&mut self, pkt: &[u8]) {
        if pkt.len() < 188 || pkt[0] != 0x47 { return; }
        let pusi = (pkt[1] & 0x40) != 0;
        let pid = ((pkt[1] & 0x1f) as u16) << 8 | pkt[2] as u16;
        let afc = (pkt[3] >> 4) & 3;
        if afc == 0 || afc == 2 { return; }
        let mut off = 4usize;
        if afc == 3 {
            let afl = pkt[4] as usize;
            off = 5 + afl;
        }
        if off >= 188 { return; }
        let payload = &pkt[off..188];
        if pid == 0 {
            if pusi { self.parse_pat(payload); }
        } else if Some(pid) == self.pmt_pid {
            if pusi { self.parse_pmt(payload); }
        } else if Some(pid) == self.video_pid {
            if pusi {
                self.finish_video();
                self.v_active = true;
                self.vbuf.clear();
            }
            if self.v_active { self.vbuf.extend_from_slice(payload); }
        } else if Some(pid) == self.audio_pid {
            if pusi {
                self.finish_audio();
                self.a_active = true;
                self.abuf.clear();
            }
            if self.a_active { self.abuf.extend_from_slice(payload); }
        }
    }

    fn parse_pat(&mut self, p: &[u8]) {
        if p.is_empty() { return; }
        let ptr = p[0] as usize;
        if 1 + ptr >= p.len() { return; }
        let s = &p[1 + ptr..];
        if s.len() < 12 || s[0] != 0x00 { return; }
        let sec_len = ((s[1] as usize & 0x0f) << 8) | s[2] as usize;
        let end = (3 + sec_len).min(s.len());
        if end < 8 { return; }
        let limit = end - 4;
        let mut i = 8;
        while i + 4 <= limit {
            let prog = (s[i] as u16) << 8 | s[i + 1] as u16;
            let pid = ((s[i + 2] as u16 & 0x1f) << 8) | s[i + 3] as u16;
            if prog != 0 {
                if self.pmt_pid.is_none() { self.pmt_pid = Some(pid); }
                break;
            }
            i += 4;
        }
    }

    fn parse_pmt(&mut self, p: &[u8]) {
        if p.is_empty() { return; }
        let ptr = p[0] as usize;
        if 1 + ptr >= p.len() { return; }
        let s = &p[1 + ptr..];
        if s.len() < 16 || s[0] != 0x02 { return; }
        let sec_len = ((s[1] as usize & 0x0f) << 8) | s[2] as usize;
        let end = (3 + sec_len).min(s.len());
        if end < 16 { return; }
        let prog_info_len = ((s[10] as usize & 0x0f) << 8) | s[11] as usize;
        let limit = end - 4;
        let mut i = 12 + prog_info_len;
        while i + 5 <= limit {
            let st = s[i];
            let pid = ((s[i + 1] as u16 & 0x1f) << 8) | s[i + 2] as u16;
            let es_len = ((s[i + 3] as usize & 0x0f) << 8) | s[i + 4] as usize;
            match st {
                0x1b | 0x24 | 0x02 => {
                    if self.video_pid.is_none() { self.video_pid = Some(pid); self.video_type = st; }
                }
                0x0f | 0x03 | 0x04 | 0x11 => {
                    if self.audio_pid.is_none() { self.audio_pid = Some(pid); self.audio_type = st; }
                }
                _ => {}
            }
            i += 5 + es_len;
        }
    }

    fn finish_video(&mut self) {
        if !self.v_active { return; }
        self.v_active = false;
        let buf = std::mem::take(&mut self.vbuf);
        if buf.is_empty() { return; }
        let (h_pts, h_dts, es_start) = match parse_pes(&buf) { Some(v) => v, None => return };
        let (pts, dts) = match (h_pts, h_dts) {
            (Some(p), Some(d)) => (p, d),
            (Some(p), None) => (p, p),
            _ => {
                let nxt = match self.last_v_dts {
                    Some(d) => d + if self.last_v_delta == 0 { 3000 } else { self.last_v_delta },
                    None => 0,
                };
                (nxt, nxt)
            }
        };
        if let Some(ld) = self.last_v_dts {
            if dts > ld { self.last_v_delta = dts - ld; }
        }
        self.last_v_dts = Some(dts);
        let es = &buf[es_start.min(buf.len())..];
        let mut data: Vec<u8> = Vec::new();
        let mut key = false;
        for nal in split_annexb(es) {
            if nal.is_empty() { continue; }
            let t = nal[0] & 0x1f;
            match t {
                9 | 12 => continue,
                7 => { if self.sps.is_empty() { self.sps = nal.to_vec(); } continue; }
                8 => {
                    if !self.pps.iter().any(|p| p.as_slice() == nal) { self.pps.push(nal.to_vec()); }
                    continue;
                }
                _ => {}
            }
            if t == 5 { key = true; }
            data.extend_from_slice(&(nal.len() as u32).to_be_bytes());
            data.extend_from_slice(nal);
        }
        if data.is_empty() { return; }
        self.video.push(VideoAU { pts, dts, data, key });
    }

    fn finish_audio(&mut self) {
        if !self.a_active { return; }
        self.a_active = false;
        let buf = std::mem::take(&mut self.abuf);
        if buf.is_empty() { return; }
        let (h_pts, _h_dts, es_start) = match parse_pes(&buf) { Some(v) => v, None => return };
        let es = &buf[es_start.min(buf.len())..];
        let mut pos = 0usize;
        let mut idx = 0u64;
        while pos + 7 <= es.len() {
            if es[pos] != 0xFF || (es[pos + 1] & 0xF6) != 0xF0 { pos += 1; continue; }
            let frame_len = (((es[pos + 3] & 0x03) as usize) << 11)
                | ((es[pos + 4] as usize) << 3)
                | (((es[pos + 5] >> 5) & 0x07) as usize);
            if frame_len < 7 || pos + frame_len > es.len() { break; }
            let obj = ((es[pos + 2] >> 6) & 0x03) + 1;
            let sf = (es[pos + 2] >> 2) & 0x0f;
            let ch = ((es[pos + 2] & 0x01) << 2) | ((es[pos + 3] >> 6) & 0x03);
            let hdr = if (es[pos + 1] & 1) == 1 { 7 } else { 9 };
            if frame_len <= hdr { pos += frame_len; continue; }
            let payload = &es[pos + hdr..pos + frame_len];
            let sr = AAC_RATES[(sf as usize).min(12)];
            let dur90 = 1024u64 * 90000 / sr.max(1) as u64;
            let p = match h_pts {
                Some(p0) => p0 + idx * dur90,
                None => self.last_a_pts.map(|x| x + dur90).unwrap_or(0),
            };
            self.last_a_pts = Some(p);
            if self.aac_info.is_none() {
                self.aac_info = Some(AacInfo { object_type: obj, sf_index: sf, channels: ch, sample_rate: sr });
            }
            self.audio.push(AacFrame { pts: p, data: payload.to_vec() });
            idx += 1;
            pos += frame_len;
        }
    }
}

fn read_ts(b: &[u8]) -> u64 {
    (((b[0] >> 1) & 0x07) as u64) << 30
        | (b[1] as u64) << 22
        | (((b[2] >> 1) & 0x7f) as u64) << 15
        | (b[3] as u64) << 7
        | ((b[4] >> 1) & 0x7f) as u64
}

fn parse_pes(buf: &[u8]) -> Option<(Option<u64>, Option<u64>, usize)> {
    if buf.len() < 9 || buf[0] != 0 || buf[1] != 0 || buf[2] != 1 { return None; }
    let flags = buf[7];
    let hdr_len = buf[8] as usize;
    let pd = (flags >> 6) & 3;
    let mut pts = None;
    let mut dts = None;
    if pd == 2 {
        if buf.len() < 14 { return None; }
        pts = Some(read_ts(&buf[9..14]));
    } else if pd == 3 {
        if buf.len() < 19 { return None; }
        pts = Some(read_ts(&buf[9..14]));
        dts = Some(read_ts(&buf[14..19]));
    }
    Some((pts, dts, 9 + hdr_len))
}

fn split_annexb(es: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::new();
    let n = es.len();
    let mut i = 0usize;
    let mut start: Option<usize> = None;
    while i + 2 < n {
        if es[i] == 0 && es[i + 1] == 0 && es[i + 2] == 1 {
            if let Some(s) = start {
                let mut e = i;
                while e > s && es[e - 1] == 0 { e -= 1; }
                if e > s { out.push(&es[s..e]); }
            }
            i += 3;
            start = Some(i);
        } else {
            i += 1;
        }
    }
    if let Some(s) = start {
        let mut e = n;
        while e > s && es[e - 1] == 0 { e -= 1; }
        if e > s { out.push(&es[s..e]); }
    }
    out
}

// ---------------------------------------------------------------------------
// SPS 解析（取宽高）与 avcC
// ---------------------------------------------------------------------------

struct BitReader<'a> { d: &'a [u8], pos: usize }
impl<'a> BitReader<'a> {
    fn new(d: &'a [u8]) -> Self { Self { d, pos: 0 } }
    fn bit(&mut self) -> Option<u32> {
        if self.pos / 8 >= self.d.len() { return None; }
        let b = (self.d[self.pos / 8] >> (7 - (self.pos % 8))) & 1;
        self.pos += 1;
        Some(b as u32)
    }
    fn bits(&mut self, n: u32) -> Option<u32> {
        let mut v = 0u32;
        for _ in 0..n { v = (v << 1) | self.bit()?; }
        Some(v)
    }
    fn ue(&mut self) -> Option<u32> {
        let mut z = 0u32;
        while self.bit()? == 0 {
            z += 1;
            if z > 31 { return None; }
        }
        if z == 0 { return Some(0); }
        let v = self.bits(z)?;
        Some((1u32 << z) - 1 + v)
    }
    fn se(&mut self) -> Option<i32> {
        let u = self.ue()? as i64;
        let v = if u % 2 == 1 { (u + 1) / 2 } else { -(u / 2) };
        Some(v as i32)
    }
}

fn parse_sps_dimensions(sps: &[u8]) -> Option<(u16, u16)> {
    if sps.len() < 5 { return None; }
    // 去掉防竞争字节 00 00 03 -> 00 00
    let mut rbsp = Vec::with_capacity(sps.len());
    let mut i = 1usize;
    while i < sps.len() {
        if i + 2 < sps.len() && sps[i] == 0 && sps[i + 1] == 0 && sps[i + 2] == 3 {
            rbsp.push(0); rbsp.push(0);
            i += 3;
        } else {
            rbsp.push(sps[i]);
            i += 1;
        }
    }
    let mut r = BitReader::new(&rbsp);
    let profile_idc = r.bits(8)?;
    r.bits(8)?;
    r.bits(8)?;
    r.ue()?; // seq_parameter_set_id
    let mut chroma_format_idc = 1u32;
    if matches!(profile_idc, 100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135) {
        chroma_format_idc = r.ue()?;
        if chroma_format_idc == 3 { r.bits(1)?; }
        r.ue()?;
        r.ue()?;
        r.bits(1)?;
        if r.bits(1)? == 1 {
            let n = if chroma_format_idc != 3 { 8 } else { 12 };
            for idx in 0..n {
                if r.bits(1)? == 1 {
                    let size = if idx < 6 { 16 } else { 64 };
                    let mut last = 8i32;
                    let mut next = 8i32;
                    for _ in 0..size {
                        if next != 0 {
                            let delta = r.se()?;
                            next = (last + delta + 256) % 256;
                        }
                        last = if next == 0 { last } else { next };
                    }
                }
            }
        }
    }
    r.ue()?; // log2_max_frame_num_minus4
    let poc_type = r.ue()?;
    if poc_type == 0 {
        r.ue()?;
    } else if poc_type == 1 {
        r.bits(1)?;
        r.se()?;
        r.se()?;
        let n = r.ue()?;
        if n > 256 { return None; }
        for _ in 0..n { r.se()?; }
    }
    r.ue()?; // max_num_ref_frames
    r.bits(1)?; // gaps_in_frame_num_value_allowed_flag
    let w_mbs = r.ue()? + 1;
    let h_units = r.ue()? + 1;
    let frame_mbs_only = r.bits(1)?;
    if frame_mbs_only == 0 { r.bits(1)?; }
    r.bits(1)?; // direct_8x8_inference_flag
    let (mut cl, mut cr, mut ct, mut cb) = (0u32, 0u32, 0u32, 0u32);
    if r.bits(1)? == 1 {
        cl = r.ue()?; cr = r.ue()?; ct = r.ue()?; cb = r.ue()?;
    }
    let (cux, cuy) = if chroma_format_idc == 0 || chroma_format_idc == 3 {
        (1u32, 2 - frame_mbs_only)
    } else {
        let sub_w = if chroma_format_idc == 1 || chroma_format_idc == 2 { 2 } else { 1 };
        let sub_h = if chroma_format_idc == 1 { 2 } else { 1 };
        (sub_w, sub_h * (2 - frame_mbs_only))
    };
    let width = w_mbs.checked_mul(16)?.checked_sub((cl + cr).checked_mul(cux)?)?;
    let height = (2 - frame_mbs_only).checked_mul(h_units)?.checked_mul(16)?
        .checked_sub((ct + cb).checked_mul(cuy)?)?;
    if width == 0 || height == 0 { return None; }
    Some((width as u16, height as u16))
}

fn build_avcc(sps: &[u8], pps: &[Vec<u8>]) -> Vec<u8> {
    let mut v = Vec::new();
    v.push(1);
    v.push(*sps.get(1).unwrap_or(&0x42));
    v.push(*sps.get(2).unwrap_or(&0));
    v.push(*sps.get(3).unwrap_or(&0x1e));
    v.push(0xFF); // 4 字节 NAL 长度
    v.push(0xE1); // 1 个 SPS
    v.extend_from_slice(&(sps.len() as u16).to_be_bytes());
    v.extend_from_slice(sps);
    v.push(pps.len() as u8);
    for p in pps {
        v.extend_from_slice(&(p.len() as u16).to_be_bytes());
        v.extend_from_slice(p);
    }
    v
}

// ---------------------------------------------------------------------------
// MP4 封装
// ---------------------------------------------------------------------------

struct Track {
    is_video: bool,
    timescale: u32,
    duration: u64,
    offset_ms: u32,
    sizes: Vec<u32>,
    stts: Vec<(u32, u32)>,
    ctts: Vec<(u32, u32)>,
    syncs: Vec<u32>,
    width: u32,
    height: u32,
    sample_entry: Vec<u8>,
    samples: Vec<Vec<u8>>,
    data_size: u64,
}

fn push_run(v: &mut Vec<(u32, u32)>, val: u32) {
    if let Some(last) = v.last_mut() {
        if last.1 == val { last.0 += 1; return; }
    }
    v.push((1, val));
}

fn w16(v: &mut Vec<u8>, x: u16) { v.extend_from_slice(&x.to_be_bytes()); }
fn w32(v: &mut Vec<u8>, x: u32) { v.extend_from_slice(&x.to_be_bytes()); }
fn w64(v: &mut Vec<u8>, x: u64) { v.extend_from_slice(&x.to_be_bytes()); }

fn begin_box(out: &mut Vec<u8>, tag: &[u8; 4]) -> usize {
    let pos = out.len();
    out.extend_from_slice(&[0, 0, 0, 0]);
    out.extend_from_slice(tag);
    pos
}
fn end_box(out: &mut Vec<u8>, pos: usize) {
    let size = (out.len() - pos) as u32;
    out[pos..pos + 4].copy_from_slice(&size.to_be_bytes());
}

fn write_matrix(out: &mut Vec<u8>) {
    for x in [0x0001_0000u32, 0, 0, 0, 0x0001_0000, 0, 0, 0, 0x4000_0000] { w32(out, x); }
}

fn push_desc_len(v: &mut Vec<u8>, len: usize) {
    if len < 0x80 {
        v.push(len as u8);
    } else {
        v.push(0x80 | ((len >> 21) & 0x7f) as u8);
        v.push(0x80 | ((len >> 14) & 0x7f) as u8);
        v.push(0x80 | ((len >> 7) & 0x7f) as u8);
        v.push((len & 0x7f) as u8);
    }
}

fn avc1_entry(avcc: &[u8], width: u16, height: u16) -> Vec<u8> {
    let mut e = Vec::new();
    let p = begin_box(&mut e, b"avc1");
    e.extend_from_slice(&[0u8; 6]);
    w16(&mut e, 1);
    w16(&mut e, 0); w16(&mut e, 0);
    w32(&mut e, 0); w32(&mut e, 0); w32(&mut e, 0);
    w16(&mut e, width);
    w16(&mut e, height);
    w32(&mut e, 0x0048_0000);
    w32(&mut e, 0x0048_0000);
    w32(&mut e, 0);
    w16(&mut e, 1);
    e.extend_from_slice(&[0u8; 32]);
    w16(&mut e, 0x0018);
    w16(&mut e, 0xFFFF);
    let pa = begin_box(&mut e, b"avcC");
    e.extend_from_slice(avcc);
    end_box(&mut e, pa);
    end_box(&mut e, p);
    e
}

fn mp4a_entry(sr: u32, channels: u16, asc: &[u8]) -> Vec<u8> {
    let mut e = Vec::new();
    let p = begin_box(&mut e, b"mp4a");
    e.extend_from_slice(&[0u8; 6]);
    w16(&mut e, 1);
    w32(&mut e, 0);
    w32(&mut e, 0);
    w16(&mut e, channels.max(1));
    w16(&mut e, 16);
    w16(&mut e, 0);
    w16(&mut e, 0);
    w32(&mut e, sr << 16);
    let pe = begin_box(&mut e, b"esds");
    e.extend_from_slice(&[0, 0, 0, 0]);
    let mut dsi = vec![0x05u8];
    push_desc_len(&mut dsi, asc.len());
    dsi.extend_from_slice(asc);
    let mut dcd = vec![0x04u8];
    let mut dcd_body = vec![0x40u8, 0x15u8, 0, 0, 0];
    dcd_body.extend_from_slice(&0u32.to_be_bytes());
    dcd_body.extend_from_slice(&0u32.to_be_bytes());
    dcd_body.extend_from_slice(&dsi);
    push_desc_len(&mut dcd, dcd_body.len());
    dcd.extend_from_slice(&dcd_body);
    let sl = [0x06u8, 1, 0x02];
    let mut es = vec![0x03u8];
    let mut es_body = vec![0u8, 0u8, 0u8];
    es_body.extend_from_slice(&dcd);
    es_body.extend_from_slice(&sl);
    push_desc_len(&mut es, es_body.len());
    es.extend_from_slice(&es_body);
    e.extend_from_slice(&es);
    end_box(&mut e, pe);
    end_box(&mut e, p);
    e
}

fn build_ftyp() -> Vec<u8> {
    let mut out = Vec::new();
    let p = begin_box(&mut out, b"ftyp");
    out.extend_from_slice(b"isom");
    w32(&mut out, 512);
    for t in [b"isom", b"iso2", b"avc1", b"mp41"] { out.extend_from_slice(t); }
    end_box(&mut out, p);
    out
}

fn write_mvhd(out: &mut Vec<u8>, next_id: u32, movie_dur: u32) {
    let p = begin_box(out, b"mvhd");
    out.extend_from_slice(&[0, 0, 0, 0]);
    w32(out, 0); w32(out, 0);
    w32(out, 1000);
    w32(out, movie_dur);
    w32(out, 0x0001_0000);
    w16(out, 0x0100);
    w16(out, 0);
    w32(out, 0); w32(out, 0);
    write_matrix(out);
    for _ in 0..6 { w32(out, 0); }
    w32(out, next_id);
    end_box(out, p);
}

fn write_table(out: &mut Vec<u8>, tag: &[u8; 4], rows: &[(u32, u32)]) {
    let p = begin_box(out, tag);
    out.extend_from_slice(&[0, 0, 0, 0]);
    w32(out, rows.len() as u32);
    for (c, v) in rows { w32(out, *c); w32(out, *v); }
    end_box(out, p);
}

fn write_trak(out: &mut Vec<u8>, tr: &Track, id: u32, offs: Option<&Vec<u32>>) {
    let dur_ms = ((tr.duration as u128 * 1000) / tr.timescale.max(1) as u128) as u32;
    let total_dur = tr.offset_ms + dur_ms;
    let p = begin_box(out, b"trak");
    // tkhd
    let p1 = begin_box(out, b"tkhd");
    out.extend_from_slice(&[0, 0, 0, 0x07]);
    w32(out, 0); w32(out, 0); w32(out, id); w32(out, 0); w32(out, total_dur);
    w32(out, 0); w32(out, 0);
    w16(out, 0); w16(out, 0);
    w16(out, if tr.is_video { 0 } else { 0x0100 });
    w16(out, 0);
    write_matrix(out);
    w32(out, if tr.is_video { tr.width << 16 } else { 0 });
    w32(out, if tr.is_video { tr.height << 16 } else { 0 });
    end_box(out, p1);
    // edts（起始偏移）
    if tr.offset_ms > 0 {
        let p2 = begin_box(out, b"edts");
        let p3 = begin_box(out, b"elst");
        out.extend_from_slice(&[0, 0, 0, 0]);
        w32(out, 2);
        w32(out, tr.offset_ms); w32(out, 0xFFFF_FFFF); w32(out, 0x0001_0000);
        w32(out, dur_ms); w32(out, 0); w32(out, 0x0001_0000);
        end_box(out, p3);
        end_box(out, p2);
    }
    // mdia
    let pm = begin_box(out, b"mdia");
    let ph = begin_box(out, b"mdhd");
    out.extend_from_slice(&[0, 0, 0, 0]);
    w32(out, 0); w32(out, 0); w32(out, tr.timescale); w32(out, tr.duration as u32);
    w16(out, 0x55C4); w16(out, 0);
    end_box(out, ph);
    let ph2 = begin_box(out, b"hdlr");
    out.extend_from_slice(&[0, 0, 0, 0]);
    w32(out, 0);
    out.extend_from_slice(if tr.is_video { b"vide" } else { b"soun" });
    w32(out, 0); w32(out, 0); w32(out, 0);
    out.extend_from_slice(if tr.is_video { b"VideoHandler\0" } else { b"SoundHandler\0" });
    end_box(out, ph2);
    let pminf = begin_box(out, b"minf");
    if tr.is_video {
        let pv = begin_box(out, b"vmhd");
        out.extend_from_slice(&[0, 0, 0, 1]);
        w16(out, 0); w16(out, 0); w16(out, 0); w16(out, 0);
        end_box(out, pv);
    } else {
        let ps = begin_box(out, b"smhd");
        out.extend_from_slice(&[0, 0, 0, 0]);
        w16(out, 0); w16(out, 0);
        end_box(out, ps);
    }
    let pd = begin_box(out, b"dinf");
    let pr = begin_box(out, b"dref");
    out.extend_from_slice(&[0, 0, 0, 0]);
    w32(out, 1);
    let pu = begin_box(out, b"url ");
    out.extend_from_slice(&[0, 0, 0, 1]);
    end_box(out, pu);
    end_box(out, pr);
    end_box(out, pd);
    let pst = begin_box(out, b"stbl");
    let psd = begin_box(out, b"stsd");
    out.extend_from_slice(&[0, 0, 0, 0]);
    w32(out, 1);
    out.extend_from_slice(&tr.sample_entry);
    end_box(out, psd);
    write_table(out, b"stts", &tr.stts);
    if !tr.ctts.is_empty() { write_table(out, b"ctts", &tr.ctts); }
    if tr.is_video && !tr.syncs.is_empty() && tr.syncs.len() < tr.sizes.len() {
        let pss = begin_box(out, b"stss");
        out.extend_from_slice(&[0, 0, 0, 0]);
        w32(out, tr.syncs.len() as u32);
        for s in &tr.syncs { w32(out, *s); }
        end_box(out, pss);
    }
    let psc = begin_box(out, b"stsc");
    out.extend_from_slice(&[0, 0, 0, 0]);
    w32(out, 1); w32(out, 1); w32(out, 1); w32(out, 1);
    end_box(out, psc);
    let psz = begin_box(out, b"stsz");
    out.extend_from_slice(&[0, 0, 0, 0]);
    w32(out, 0);
    w32(out, tr.sizes.len() as u32);
    for s in &tr.sizes { w32(out, *s); }
    end_box(out, psz);
    let pco = begin_box(out, b"stco");
    out.extend_from_slice(&[0, 0, 0, 0]);
    w32(out, tr.sizes.len() as u32);
    for i in 0..tr.sizes.len() {
        w32(out, offs.and_then(|o| o.get(i)).copied().unwrap_or(0));
    }
    end_box(out, pco);
    end_box(out, pst);
    end_box(out, pminf);
    end_box(out, pm);
    end_box(out, p);
}

fn build_moov(tracks: &[Track], offsets: Option<&Vec<Vec<u32>>>, movie_dur: u32) -> Vec<u8> {
    let mut moov = Vec::new();
    let p = begin_box(&mut moov, b"moov");
    write_mvhd(&mut moov, tracks.len() as u32 + 1, movie_dur);
    for (i, tr) in tracks.iter().enumerate() {
        write_trak(&mut moov, tr, i as u32 + 1, offsets.map(|o| &o[i]));
    }
    end_box(&mut moov, p);
    moov
}

fn write_mp4(output: &Path, tracks: &[Track], movie_dur: u32) -> Result<u64, String> {
    let ftyp = build_ftyp();
    let moov_measure = build_moov(tracks, None, movie_dur);
    let data_start = (ftyp.len() + moov_measure.len() + 8) as u64;
    let mut offsets: Vec<Vec<u32>> = Vec::with_capacity(tracks.len());
    let mut cur = data_start;
    let mut mdat_payload = 0u64;
    for tr in tracks {
        let mut offs = Vec::with_capacity(tr.sizes.len());
        for s in &tr.sizes {
            if cur > u32::MAX as u64 { return Err("文件超过 4GB，暂不支持封装为 MP4".into()); }
            offs.push(cur as u32);
            cur += *s as u64;
        }
        mdat_payload += tr.data_size;
        offsets.push(offs);
    }
    if mdat_payload + 8 + 16 > u32::MAX as u64 { return Err("文件超过 4GB，暂不支持封装为 MP4".into()); }
    let moov = build_moov(tracks, Some(&offsets), movie_dur);
    if moov.len() != moov_measure.len() { return Err("内部错误：moov 长度变化".into()); }
    let mut out = BufWriter::new(File::create(output).map_err(|e| format!("创建 MP4 失败：{e}"))?);
    out.write_all(&ftyp).map_err(|e| format!("写入失败：{e}"))?;
    out.write_all(&moov).map_err(|e| format!("写入失败：{e}"))?;
    if mdat_payload + 8 > u32::MAX as u64 { return Err("文件超过 4GB，暂不支持封装为 MP4".into()); }
    out.write_all(&((mdat_payload + 8) as u32).to_be_bytes()).map_err(|e| format!("写入失败：{e}"))?;
    out.write_all(b"mdat").map_err(|e| format!("写入失败：{e}"))?;
    for tr in tracks {
        for s in &tr.samples {
            out.write_all(s).map_err(|e| format!("写入失败：{e}"))?;
        }
    }
    out.flush().map_err(|e| format!("写入失败：{e}"))?;
    let total = ftyp.len() as u64 + moov.len() as u64 + 8 + mdat_payload;
    let _ = w64;
    Ok(total)
}

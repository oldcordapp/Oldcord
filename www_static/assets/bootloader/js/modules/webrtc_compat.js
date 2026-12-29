/*
 * WebRTC / media compatibility layer for 2015-2018 clients. Everything voice, video and screenshare
 * related lives here, in two halves:
 *
 *  - patchWebRTCScript(script): source-text replacements on the client bundle, called from
 *    patcher.js. Keep them here, not in patcher.js, so all media fixes are in one place.
 *  - patchWebRTC(): runtime patches to the browser's RTCPeerConnection / getUserMedia, called once
 *    from main.js before the client scripts run. These behave the same however a build was minified,
 *    so prefer them over new source replacements where possible.
 *
 * The 2017 media engine never shows the browser the server's SDP: its FakePeerConnection builds the
 * remote description locally (SDP.js). patcher.js puts every browser on that code's Firefox (unified
 * plan) path, one m-line per remote SSRC, and this file translates what it produces into SDP that
 * modern browsers accept and keep accepting across renegotiations:
 *
 *  - opus is forced to payload type 109 so all clients share one PT (forceOpusPayloadType).
 *  - remote descriptions are aligned to the browser's own m-lines (unifyRemoteDescription).
 *  - remote track ids are rebuilt from msid, and removals reach the client (fixRemoteTrack).
 *  - local track swaps reuse the first audio/video transceivers (patchTrackSwapping).
 *  - screenshare: the Chrome extension the client expects is emulated with getDisplayMedia
 *    (patchScreenshare).
 */

const noop = () => {};

const IS_FIREFOX = /Firefox/.test(navigator.userAgent);

// bump when changing this file; logged on load so a stale cached module is easy to spot
const VERSION = 'video-2018-1';

const OPUS_PAYLOAD_TYPE = 109; // Firefox's default; force Chrome to match so every client uses the same PT

// Swap the opus payload type with 109 throughout an SDP (m= lines, rtpmap, fmtp, rtcp-fb, rtx apt=),
// so whatever codec previously owned 109 takes opus' old number and nothing collides in the BUNDLE.
function forceOpusPayloadType(sdp) {
  if (typeof sdp !== 'string') return sdp;

  const match = sdp.match(/a=rtpmap:(\d+) opus\/48000/i);
  if (!match) return sdp;

  const from = match[1];
  const to = String(OPUS_PAYLOAD_TYPE);
  if (from === to) return sdp;

  const swap = (pt) => (pt === from ? to : pt === to ? from : pt);

  return sdp
    .split(/\r\n|\n/)
    .map((line) => {
      if (line.startsWith('m=')) {
        const parts = line.split(' ');
        return parts.map((p, i) => (i >= 3 ? swap(p) : p)).join(' ');
      }

      line = line.replace(/^(a=(?:rtpmap|fmtp|rtcp-fb):)(\d+)/, (_, prefix, pt) => prefix + swap(pt));
      line = line.replace(/(\bapt=)(\d+)/, (_, prefix, pt) => prefix + swap(pt));
      // RED's fmtp is a bare PT list ("a=fmtp:63 111/111") pointing at the redundant codec
      line = line.replace(/^(a=fmtp:\d+ )(\d+(?:\/\d+)+)$/, (_, prefix, list) =>
        prefix + list.split('/').map(swap).join('/'),
      );
      return line;
    })
    .join('\r\n');
}

function mungeDescription(desc) {
  if (!desc || desc.type !== 'offer' || typeof desc.sdp !== 'string') return desc;

  const sdp = forceOpusPayloadType(desc.sdp);
  if (sdp === desc.sdp) return desc;

  return new RTCSessionDescription({ type: desc.type, sdp });
}

function splitSections(sdp) {
  const lines = sdp.split(/\r\n|\n/).filter((l) => l.length > 0);
  const session = [];
  const sections = [];
  let current = null;

  for (const line of lines) {
    if (line.startsWith('m=')) {
      current = { kind: line.slice(2).split(' ')[0], lines: [line] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      session.push(line);
    }
  }

  for (const s of sections) {
    const midLine = s.lines.find((l) => l.startsWith('a=mid:'));
    s.mid = midLine ? midLine.slice(6) : null;
    s.rejected = s.lines[0].split(' ')[1] === '0';
  }

  return { session, sections };
}

const DIRECTION_LINE = /^a=(?:sendrecv|sendonly|recvonly|inactive)$/;

function getDirection(lines) {
  const line = lines.find((l) => DIRECTION_LINE.test(l));
  return line ? line.slice(2) : 'sendrecv';
}

function hasDir(dir, what) {
  return dir === 'sendrecv' || dir === `${what}only`;
}

/*
 * Translate a FakePeerConnection description before the browser applies it.
 *
 *  - mids/m-line count: the generated mids are m-line indexes; take the browser's own mid
 *    for every index it already has, and make an answer exactly as long as the offer.
 *  - setup (Chromium only, rewriteSetup): fake offers say a=setup:active, which would flip
 *    Chrome's DTLS role on the live transport. Use actpass so Chrome keeps its role.
 *  - a=ssrc:0: the "default" sections signal SSRC 0, which Chrome can't add as a recv stream.
 *  - extmap: ids from the old plan-b branch clash with the browser's own ids in the BUNDLE;
 *    keep only id->uri pairs the browser itself uses.
 *  - direction: an answer may only narrow what the offer allowed (Firefox rejects anything else,
 *    e.g. the "default" video answered sendrecv to a recvonly offer when no camera is on).
 *  - removed streams: the client rejects (port 0) the m-line of a user who left or turned their
 *    camera off. That stops the transceiver for good, so the same SSRC can never come back on
 *    it. Keep it alive as a=inactive instead; the browser then removes the track from its stream
 *    (forwarded to the client in fixRemoteTrack).
 */
/*
 * Offers from the late-2018 engine list *every* m-line of the browser's last offer as an "outbound"
 * echo first, then all inbound streams with their own mids ("audio_inbound_0", ...). Once the browser
 * has an m-line for an inbound stream, the next offer therefore carries it twice: an echo at the
 * browser's index (with a copy of the outbound a=msid, which Chrome rejects outright) and the real
 * section further down (which would land on a brand new m-line).
 *
 * So: for each of the browser's m-lines, prefer the client's section with that same mid; otherwise
 * the one at that index. Sections displaced from the browser's indexes (the echoes) are dropped, and
 * the rest (new streams) are appended. With the 2017 engine the mids *are* the indexes, so this keeps
 * its order as-is.
 */
function alignOfferSections(remoteSections, localSections) {
  const byMid = new Map();
  remoteSections.forEach((s, i) => {
    if (s.mid !== null && !byMid.has(s.mid)) byMid.set(s.mid, i);
  });

  const used = new Set();
  const placed = localSections.map((l, i) => {
    const j = l.mid !== null ? byMid.get(l.mid) : undefined;
    const k = j !== undefined && !used.has(j) ? j : i;
    if (k < remoteSections.length && !used.has(k)) {
      used.add(k);
      return remoteSections[k];
    }
    // nothing left for this m-line (an offer can't drop it): revived as inactive below
    const [, , proto, pt] = l.lines[0].split(' ');
    return { kind: l.kind, mid: null, rejected: true, lines: [`m=${l.kind} 0 ${proto} ${pt}`] };
  });

  const appended = remoteSections.filter((s, i) => !used.has(i) && i >= localSections.length);
  return [...placed, ...appended];
}

function unifyRemoteDescription(type, remoteSdp, localSdp, rewriteSetup) {
  if (typeof remoteSdp !== 'string') return remoteSdp;

  const remote = splitSections(remoteSdp);
  if (remote.sections.length === 0) return remoteSdp;

  const local = typeof localSdp === 'string' ? splitSections(localSdp) : { session: [], sections: [] };

  const localExt = new Map();
  for (const s of local.sections) {
    for (const l of s.lines) {
      const m = l.match(/^a=extmap:(\d+)(?:\/\w+)? (\S+)/);
      if (m) localExt.set(m[1], m[2]);
    }
  }

  let sections = remote.sections;

  if (type === 'offer' && local.sections.length > 0) {
    sections = alignOfferSections(remote.sections, local.sections);
  }

  if (type === 'answer' && local.sections.length > 0) {
    sections = sections.slice(0, local.sections.length);
    for (let i = sections.length; i < local.sections.length; i++) {
      const o = local.sections[i];
      const [, , proto, pt] = o.lines[0].split(' ');
      sections.push({ kind: o.kind, mid: null, rejected: true, lines: [`m=${o.kind} 0 ${proto} ${pt}`] });
    }
  }

  const localMids = new Set(local.sections.map((s) => s.mid).filter((m) => m !== null));
  const usedMids = new Set();
  const seenMsids = new Set(); // Chrome rejects the whole description on a repeated a=msid line
  const out = [];
  const bundled = [];

  sections.forEach((s, i) => {
    const l = local.sections[i];

    let mid = l && l.mid !== null ? l.mid : s.mid !== null ? s.mid : String(i);
    if (!l && (localMids.has(mid) || usedMids.has(mid))) mid = `oc${i}`;
    usedMids.add(mid);

    let lines = s.lines;
    let rejected = s.rejected;
    const localRejected = !!(l && l.rejected);

    if (rejected && !localRejected) {
      const template = sections.find((t) => t.kind === s.kind && !t.rejected);
      if (template) {
        lines = template.lines.filter(
          (line) => !/^a=(?:mid|msid|ssrc|ssrc-group):/.test(line) && !DIRECTION_LINE.test(line),
        );
        lines.push('a=inactive');
        rejected = false;
      }
    }

    if (rejected || localRejected) {
      const [, , proto, pt] = s.lines[0].split(' ');
      out.push(`m=${s.kind} 0 ${proto} ${pt}`, 'c=IN IP4 0.0.0.0', 'a=inactive', `a=mid:${mid}`);
      return;
    }

    lines = lines.filter((line) => {
      if (line.startsWith('a=mid:')) return false;
      if (/^a=ssrc:0 /.test(line)) return false;
      if (line.startsWith('a=msid:')) {
        if (seenMsids.has(line)) return false;
        seenMsids.add(line);
      }

      const ext = line.match(/^a=extmap:(\d+)(?:\/\w+)? (\S+)/);
      if (ext && localExt.size > 0 && localExt.get(ext[1]) !== ext[2]) return false;

      return true;
    });

    if (type === 'offer') {
      if (rewriteSetup) lines = lines.map((line) => (line === 'a=setup:active' ? 'a=setup:actpass' : line));
    } else if (l) {
      const localDir = getDirection(l.lines);
      const remoteDir = getDirection(lines);
      const send = hasDir(remoteDir, 'send') && hasDir(localDir, 'recv');
      const recv = hasDir(remoteDir, 'recv') && hasDir(localDir, 'send');
      const dir = send && recv ? 'sendrecv' : send ? 'sendonly' : recv ? 'recvonly' : 'inactive';
      if (dir !== remoteDir) lines = [...lines.filter((line) => !DIRECTION_LINE.test(line)), `a=${dir}`];
    }

    lines.push(`a=mid:${mid}`);
    bundled.push(mid);
    out.push(...lines);
  });

  const session = remote.session.filter((l) => !l.startsWith('a=group:BUNDLE'));
  if (bundled.length > 0) session.push(`a=group:BUNDLE ${bundled.join(' ')}`);

  return [...session, ...out].join('\r\n') + '\r\n';
}

// Debugging aid: run __oldcordVideoDebug() in the console of someone who should be seeing video. It
// prints, per peer connection, the browser's inbound video stats (are packets arriving, are frames
// decoding, keyframe requests), the transceivers, and every <video> element on the page.
const trackedPCs = new Set();

// webpack 4: pushing a chunk whose entry module runs immediately hands us __webpack_require__ (and
// with it the module cache, req.c), so the debug helper can read the client's own stores
let wpRequire = null;
function webpackRequire() {
  if (wpRequire || !window.webpackJsonp) return wpRequire;
  const id = 'oldcord_debug_' + Date.now();
  window.webpackJsonp.push([[id], { [id]: (module, exports, req) => (wpRequire = req) }, [[id]]]);
  return wpRequire;
}

async function videoDebug() {
  for (const pc of trackedPCs) {
    if (pc.signalingState === 'closed') {
      trackedPCs.delete(pc);
      continue;
    }

    const stats = await pc.getStats();
    const inbound = [];
    stats.forEach((r) => {
      if (r.type !== 'inbound-rtp' || (r.kind || r.mediaType) !== 'video') return;
      const codec = r.codecId && stats.get(r.codecId);
      inbound.push({
        ssrc: r.ssrc,
        mid: r.mid,
        codec: codec ? `${codec.mimeType} pt ${codec.payloadType}` : undefined,
        packetsReceived: r.packetsReceived,
        packetsLost: r.packetsLost,
        framesReceived: r.framesReceived,
        framesDecoded: r.framesDecoded,
        keyFramesDecoded: r.keyFramesDecoded,
        framesDropped: r.framesDropped,
        pli: r.pliCount,
        fir: r.firCount,
        nack: r.nackCount,
        size: r.frameWidth ? `${r.frameWidth}x${r.frameHeight}` : undefined,
        decoder: r.decoderImplementation,
      });
    });

    console.log(`[Oldcord webrtc_compat ${VERSION}] pc ${pc.connectionState || pc.iceConnectionState}: inbound video`);
    console.table(inbound);
    console.table(
      pc.getTransceivers().map((t) => ({
        mid: t.mid,
        kind: t.receiver.track && t.receiver.track.kind,
        direction: t.direction,
        current: t.currentDirection,
        recvTrack: t.receiver.track && `${t.receiver.track.id} ${t.receiver.track.readyState}${t.receiver.track.muted ? ' muted' : ''}`,
        sendTrack: t.sender.track && `${t.sender.track.kind} ${t.sender.track.readyState}`,
      })),
    );
  }

  // what the UI sees: voice states (selfVideo) and the stream id the client has for each user
  try {
    const req = webpackRequire();
    const exportsOf = (pred) => {
      for (const m of Object.values((req && req.c) || {})) {
        const d = m && m.exports && (m.exports.default || m.exports);
        try {
          if (d && pred(d)) return d;
        } catch {
          // getters on some modules throw; skip them
        }
      }
      return null;
    };
    const streams = exportsOf((d) => typeof d.getStreamId === 'function');
    const registry = exportsOf((d) => typeof d.getVideoStream === 'function' && typeof d.registerVideoStream === 'function');
    const voice = exportsOf((d) => typeof d.getVoiceStates === 'function' && typeof d.hasVideo === 'function');
    const [, , guildId, channelId] = location.pathname.split('/');
    const states = voice ? voice.getVoiceStates(guildId === '@me' ? null : guildId) : {};

    console.table(
      Object.values(states)
        .map((s) => {
          const streamId = streams && streams.getStreamId(s.userId);
          const stream = streamId && registry && registry.getVideoStream(streamId);
          return {
            user: s.userId,
            channel: s.channelId === channelId ? `${s.channelId} (this)` : s.channelId,
            selfVideo: s.selfVideo,
            streamId,
            tracks: stream ? stream.getTracks().map((t) => `${t.kind}:${t.readyState}${t.muted ? ':muted' : ''}`).join(', ') : '',
          };
        }),
    );
    if (!streams || !voice) console.log('webpack stores not found:', { streams: !!streams, registry: !!registry, voice: !!voice });
  } catch (err) {
    console.log('could not read client stores:', err);
  }

  console.table(
    [...document.querySelectorAll('video')].map((v) => ({
      class: v.className,
      readyState: v.readyState,
      size: `${v.videoWidth}x${v.videoHeight}`,
      paused: v.paused,
      tracks: v.srcObject
        ? v.srcObject
            .getTracks()
            .map((t) => `${t.kind}:${t.id}:${t.readyState}${t.muted ? ':muted' : ''}`)
            .join(', ')
        : String(v.src || '(none)'),
    })),
  );
}

function patchRemoteDescriptions(proto) {
  const origSetRemoteDescription = proto.setRemoteDescription;
  window.__oldcordVideoDebug = videoDebug;

  proto.setRemoteDescription = function (desc, ...rest) {
    trackedPCs.add(this);
    const local = this.localDescription;
    const original = desc && desc.sdp;

    if (desc && (desc.type === 'offer' || desc.type === 'answer')) {
      const sdp = unifyRemoteDescription(desc.type, desc.sdp, local ? local.sdp : null, !IS_FIREFOX);
      if (sdp !== desc.sdp) desc = new RTCSessionDescription({ type: desc.type, sdp });
    }

    const result = origSetRemoteDescription.call(this, desc, ...rest);
    if (result && typeof result.catch === 'function') {
      result.catch((err) => {
        console.error(
          `[Oldcord webrtc_compat ${VERSION}] setRemoteDescription(${desc && desc.type}) failed:`, err,
          '\n--- client generated ---\n' + original,
          '\n--- after unify ---\n' + (desc && desc.sdp),
          '\n--- local ---\n' + (local && local.sdp),
        );
      });
    }
    return result;
  };
}

// Unified plan doesn't keep the a=msid track id (Chrome gives remote tracks random ids), but the client
// derives the user from track.id ("a<userId>-<ssrc>" / "v<userId>-<ssrc>"). The msid *stream* id
// survives, so rebuild it. Removal: an inactive m-line doesn't end the track, it removes it from its
// stream, so forward that to the client's track.onended (which tears down the user's Output/video).
const watchedStreams = new WeakSet();

function fixRemoteTrack(e) {
  const track = e && e.track;
  const stream = e && e.streams && e.streams[0];
  if (!track || !stream) return;

  const id = /^default/.test(stream.id) ? 'default' : (track.kind === 'audio' ? 'a' : 'v') + stream.id;
  if (track.id !== id) {
    try {
      Object.defineProperty(track, 'id', { value: id, configurable: true });
    } catch {
      // leave it; the client will just mis-key this track
    }
  }

  if (!watchedStreams.has(stream)) {
    watchedStreams.add(stream);
    stream.addEventListener('removetrack', (ev) => {
      if (ev.track && typeof ev.track.onended === 'function') ev.track.onended(new Event('ended'));
    });
  }
}

function patchOnTrack(proto) {
  const ontrack = Object.getOwnPropertyDescriptor(proto, 'ontrack');
  if (!ontrack || !ontrack.set) return;

  Object.defineProperty(proto, 'ontrack', {
    configurable: true,
    enumerable: ontrack.enumerable,
    get() {
      return this.__oldcordOnTrack !== undefined ? this.__oldcordOnTrack : ontrack.get.call(this);
    },
    set(fn) {
      this.__oldcordOnTrack = fn;
      ontrack.set.call(
        this,
        typeof fn === 'function'
          ? function (e) {
              fixRemoteTrack(e);
              return fn.call(this, e);
            }
          : fn,
      );
    },
  });
}

// The client swaps its whole local stream (removeTrack all, addTrack all) on every device change or
// camera toggle. Under unified plan a transceiver that has sent can't be reused by addTrack, so each
// swap would append new m-lines after the remote users' ones and break the client's index-based fake
// SDP. Keep the first audio/video transceivers (the client's "default" m-lines) and swap tracks on
// them instead. removeTrack also drops the transceiver to recvonly so the next offer has no a=ssrc for
// it: that is how the client notices the camera went off and reports video_ssrc 0 (op 12).
function patchTrackSwapping(proto) {
  const origAddTrack = proto.addTrack;
  const origRemoveTrack = proto.removeTrack;
  if (!origAddTrack || !origRemoveTrack || !proto.getTransceivers) return;

  const released = new WeakSet();
  const isStopped = (t) => t.stopped || t.currentDirection === 'stopped';

  proto.removeTrack = function (sender) {
    const t = this.getTransceivers().find((tr) => tr.sender === sender);
    if (!t || isStopped(t)) return origRemoveTrack.call(this, sender);

    released.add(sender);
    sender.replaceTrack(null).catch(noop);
    if (t.direction === 'sendrecv') t.direction = 'recvonly';
    else if (t.direction === 'sendonly') t.direction = 'inactive';
  };

  proto.addTrack = function (track, ...streams) {
    const live = this.getTransceivers().filter((tr) => !isStopped(tr));
    const ofKind = (tr) => tr.receiver.track && tr.receiver.track.kind === track.kind;
    const first = live.find(ofKind);

    // 1. the transceiver the client just released for this kind (it always removeTracks, then addTracks)
    // 2. one still holding this very track: removeTrack's replaceTrack(null) is async, so it can still be
    //    attached, and native addTrack would throw "This track is already set on a sender"
    // 3. the client's first m-line of the kind, while it sends nothing (the recvonly default)
    const t =
      live.find((tr) => released.has(tr.sender) && ofKind(tr)) ||
      live.find((tr) => tr.sender.track === track) ||
      (first && first.sender.track === null ? first : null);

    if (t) {
      released.delete(t.sender);
      t.sender.replaceTrack(track).catch(noop);
      if (t.sender.setStreams) t.sender.setStreams(...streams);
      if (t.direction === 'recvonly') t.direction = 'sendrecv';
      else if (t.direction === 'inactive') t.direction = 'sendonly';
      return t.sender;
    }

    return origAddTrack.call(this, track, ...streams);
  };
}

// The server only sets up video for a client whose first offer carries VP8 (it reads the payload
// type from it). Some builds don't ask to receive video on every browser (Firefox's first offer came
// out audio-only), so make sure the initial offer has an audio and a video m-line, in that order: the
// client's fake SDP puts its "default" audio and video sections at indexes 0 and 1. addTrack later
// reuses these transceivers (patchTrackSwapping), so no extra m-lines appear.
function ensureDefaultTransceivers(pc) {
  if (pc.localDescription || !pc.getTransceivers || !pc.addTransceiver) return;

  const kinds = pc.getTransceivers().map((t) => t.receiver.track && t.receiver.track.kind);
  try {
    if (!kinds.includes('audio')) {
      if (kinds.includes('video')) return; // someone already made video first; don't reorder
      pc.addTransceiver('audio', { direction: 'recvonly' });
    }
    if (!kinds.includes('video')) pc.addTransceiver('video', { direction: 'recvonly' });
  } catch {
    // old browser without transceivers: offerToReceiveVideo is all we have
  }
}

// ---------------------------------------------------------------------------------------------------
// Screenshare
//
// In the browser the client asks Discord's long-dead Chrome extension for a capture id:
//   chrome.runtime.sendMessage(EXT_ID, {command: 'SCREENSHARE'}, cb)  ->  {type: SUCCESS, streamId}
// and then opens it with Chrome's old private constraint:
//   getUserMedia({video: {mandatory: {chromeMediaSource: 'desktop', chromeMediaSourceId: streamId}}})
// patchWebRTCScript points that sendMessage call at window.__oldcordScreenshare (on every browser,
// Electron keeps its native source picker) and this emulates the extension with getDisplayMedia, the
// browser's own screen/window/tab picker.
//
// getDisplayMedia needs a user gesture, so it is called right in the click (sendMessage), not later in
// getUserMedia. The client then asks for the desktop stream again on every input change (mic, camera,
// mute) and stops the previous stream's tracks each time, so getUserMedia hands out clones of one
// capture: stopping a clone doesn't end the share. The capture itself is stopped once the client stops
// the latest clone without asking for a new one (screenshare turned off), and when the user ends it
// from the browser's own "Stop sharing" bar every clone ends, which the client already handles.
// ---------------------------------------------------------------------------------------------------

const SCREENSHARE_STREAM_ID = 'oldcord-display';

const screenshare = {
  capture: null, // MediaStream from getDisplayMedia
  latest: null, // the clone the client currently holds

  stop() {
    if (this.capture) this.capture.getTracks().forEach((t) => t.stop());
    this.capture = null;
    this.latest = null;
  },

  live() {
    return !!this.capture && this.capture.getVideoTracks().some((t) => t.readyState === 'live');
  },

  open() {
    const md = navigator.mediaDevices;
    if (!md || typeof md.getDisplayMedia !== 'function') {
      return Promise.reject(new Error('getDisplayMedia is not supported in this browser'));
    }

    this.stop();
    return md.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: false }).then((stream) => {
      this.capture = stream;
      return stream;
    });
  },

  // a fresh clone for the client; its stop() ends the capture only if nothing newer was handed out
  take() {
    const clone = this.capture.clone();
    this.latest = clone;
    for (const track of clone.getTracks()) {
      const stop = track.stop.bind(track);
      track.stop = () => {
        stop();
        if (this.latest === clone) this.stop();
      };
    }
    return clone;
  },

  // emulates chrome.runtime.sendMessage(extensionId, message, callback) for the screenshare extension
  sendMessage(_extensionId, message, callback) {
    const reply = typeof callback === 'function' ? callback : noop;
    if (!message || message.command !== 'SCREENSHARE') {
      setTimeout(() => reply({ type: 'UNKNOWN_COMMAND' }));
      return;
    }

    this.open().then(
      () => reply({ type: 'SCREENSHARE_START_SUCCESS', streamId: SCREENSHARE_STREAM_ID }),
      (err) => {
        console.info(`[Oldcord webrtc_compat ${VERSION}] screenshare cancelled:`, err && (err.message || err.name));
        reply({ type: 'SCREENSHARE_START_CANCEL' });
      },
    );
  },
};

function isDesktopConstraint(constraints) {
  const video = constraints && constraints.video;
  const mandatory = video && typeof video === 'object' && video.mandatory;
  return !!mandatory && mandatory.chromeMediaSource === 'desktop';
}

function getDesktopStream() {
  if (screenshare.live()) return Promise.resolve(screenshare.take());
  // no live capture (e.g. ended from the browser bar while the client still wanted it): ask again;
  // works where the browser still counts the last click as a user gesture
  return screenshare.open().then(() => screenshare.take());
}

function patchScreenshare() {
  if (window.__oldcordScreenshare) return;
  window.__oldcordScreenshare = { sendMessage: screenshare.sendMessage.bind(screenshare) };

  const md = navigator.mediaDevices;
  if (md && typeof md.getUserMedia === 'function') {
    const origGetUserMedia = md.getUserMedia.bind(md);
    md.getUserMedia = (constraints) =>
      isDesktopConstraint(constraints) ? getDesktopStream() : origGetUserMedia(constraints);
  }

  // pre-promise builds use the callback API
  for (const name of ['getUserMedia', 'webkitGetUserMedia', 'mozGetUserMedia']) {
    const orig = navigator[name];
    if (typeof orig !== 'function') continue;
    navigator[name] = function (constraints, success, failure) {
      if (!isDesktopConstraint(constraints)) return orig.call(navigator, constraints, success, failure);
      getDesktopStream().then(success, failure);
    };
  }
}

// ---------------------------------------------------------------------------------------------------
// Source replacements (called from patcher.js for every client script)
// ---------------------------------------------------------------------------------------------------

/**
 * Rewrites the WebRTC / media parts of a client script. Order matters within each era's block.
 * @param {string} script client source
 * @param {{oldplunger: boolean, forceP2P: boolean}} options oldplunger handles some of these itself;
 *   forceP2P is the "forceWebRtcP2P" patch toggle
 */
export function patchWebRTCScript(script, { oldplunger = false, forceP2P = false } = {}) {
  // 2017-2018: the select_protocol sdp is truncated to these lines; the server also needs extmaps
  // and the DTLS fingerprint
  script = script.replaceAll(`^a=ice|opus|VP8`, `^a=ice|a=extmap|a=fingerprint|opus|VP8`);
  script = script.replaceAll(`^a=ice|opus|VP9`, `^a=ice|a=extmap|a=fingerprint|opus|VP9`);
  // Firefox's unified-plan mids: modern browsers want them numeric (unifyRemoteDescription maps them)
  script = script.replaceAll(`"sdparta_"+`, ``);
  script = script.replaceAll(`sdparta_`, ``);

  // 2017 - Sept 2018: the browser engine only fetches /voice/ice and hands the servers to its
  // RTCPeerConnection in p2p mode, so STUN/TURN never reach the normal (rtc-server) voice path
  script = script.replaceAll(
    /(case \w+\.(?:Features|MediaEngineFeatures)\.ICE:)return this\.p2p/g,
    '$1return!0',
  );

  // 2015-2016: no munging and no plan-b, the server's SDP can be used as-is
  script = script.replace(
    `E["default"].createSessionDescription(e,this.payloadType,this.remoteSDP,t,n)`,
    `new RTCSessionDescription({type:e,sdp:this.remoteSDP})`,
  ); // dec 2015
  script = script.replace(
    `c["default"].createSessionDescription(e,this.payloadType,this.remoteSDP,t,n,this.bitrate)`,
    `new RTCSessionDescription({type:e,sdp:this.remoteSDP})`,
  ); // 2016
  script = script.replace(`.src=URL.createObjectURL`, `.srcObject=`); // 2015-2016 audio playback (createObjectURL(MediaStream) is gone)
  script = script.replace(`d(e,t,n,o,r)`, `n`); // 2015 sdp munging

  // Force the 2017 media engine's Firefox (unified plan) path on every other browser: modern Chromium
  // is unified-plan only, and the plan-b path packs every remote user into one m-line, of which
  // Chrome only plays the first. Scoped to the chunk that holds the 2017 SDP builder (FakePeerConnection's
  // default sections), so other builds/chunks are untouched. The runtime side that makes this SDP
  // acceptable to Chromium is patchRemoteDescriptions, patchOnTrack and patchTrackSwapping above.
  if (/\[0,(["'])default\1,(["'])audio\2,(?:!0|true)\]/.test(script)) {
    if (!IS_FIREFOX) {
      // SDP.js (unified m-lines, a=msid) + PeerConnection.js (ontrack instead of onaddstream)
      script = script.replaceAll(/"Firefox"===\w+(?:\.default|\["default"\])\.name/g, '!0');
    }

    // All browsers: keep the "default" (local) video m-line alive instead of rejecting it. A rejected
    // m-line means the camera can never be sent, and it stops the browser's video transceiver, which
    // then gets recycled under a new mid and desyncs every later m-line.
    script = script.replace(/\[0,(["'])default\1,(["'])video\2,(?:!1|false)\]/, '[0,"default","video",!0]');
  }

  // Late 2018 media engine (FakePeerConnection with outboundStreams and "<type>_inbound_<n>" mids): it
  // is unified-plan aware, but again only on Firefox; everything else gets plan-b SDP, of which modern
  // Chromium plays one stream. Put other browsers on the Firefox path, but only in the SDP builder
  // (generateSessionDescription, makeMedia, its extmaps) and FakePeerConnection._getSSRCs. Other
  // "Firefox" checks in this build are real browser quirks (e.g. offerToReceiveVideo) and stay.
  if (!IS_FIREFOX && script.includes('_inbound_') && script.includes('outboundStreams')) {
    script = script
      // generateSessionDescription: unified (one m-line per ssrc, with the browser's mids)
      .replace(/"Firefox"===\w+\.default\.name(?=\)\{var \w+="answer"===\w+\?"passive":"active")/, '!0')
      // makeMedia: a=msid + a single cname ssrc line, no plan-b ssrc groups
      .replace(/"Firefox"===\w+\.default\.name(?=\)\{var \w+=\w+\.find\(function\(\w+\)\{return"msid"===)/, '!0')
      // makeMedia: Chrome-only extmap ids (clash with the browser's; unifyRemoteDescription drops them anyway)
      .replaceAll(/"Firefox"!==\w+\.default\.name(?=&&(?:\(\w+\.ext=|\w+\.ext\.push\())/g, '!1')
      // _getSSRCs: list the outbound m-lines too, so answers map onto the browser's own mids
      .replace(/if\("Firefox"!==\w+\.default\.name\)return this\._connected/, 'if(!1)return this._connected');
  }

  // 2015 - first 2017 builds: legacy constructor / offer constraints
  script = script.replaceAll(
    /new\s+RTCPeerConnection\s*\(({\s*iceServers\s*:\s*\w+\s*})\s*,\s*{\s*optional\s*:\s*\[\s*{\s*DtlsSrtpKeyAgreement\s*:\s*(?:!0|true)\s*}\s*]\s*}\)/g,
    'new RTCPeerConnection($1)',
  );
  script = script.replaceAll(
    `{mandatory:{OfferToReceiveAudio:!0,OfferToReceiveVideo:!1},optional:[{VoiceActivityDetection:!0}]};`,
    `{OfferToReceiveAudio:!0,OfferToReceiveVideo:!1};`,
  );

  // Screenshare: send the extension request to the emulation in patchScreenshare, on every browser
  // (Firefox has no window.chrome; Chrome's has no runtime.sendMessage for web pages any more). The
  // desktop app keeps its native source picker.
  script = script.replaceAll('window.chrome.runtime.sendMessage(', 'window.__oldcordScreenshare.sendMessage(');
  const extensionCheck = /null!=window\.chrome(?=[^;]{0,40}?window\.__oldcordScreenshare)/;
  if (extensionCheck.test(script)) {
    script = script.replace(extensionCheck, '(!window.DiscordNative&&!!window.__oldcordScreenshare)');
  } else {
    // a build where the check doesn't sit next to the call: old behaviour, the (native) source picker
    script = script.replace('null!=window.chrome', 'null!=window.fuckChromelol');
  }
  script = script.replace('window.chrome.app.isInstalled', 'true');

  // Screenshare and video were Chrome-only; both work on any browser with getDisplayMedia/VP8 now
  script = script.replace('!_.default.supports(p.Features.DESKTOP_CAPTURE)', 'false');
  script = script.replace(
    /case (\w+\.Features\.VIDEO):((?:case \w+\.Features\.\w+:)*return"Chrome"===\w+\.default\.name)/,
    'case $1:return!0;$2',
  );
  if (navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function') {
    script = script.replace(
      /case (\w+\.Features\.DESKTOP_CAPTURE):((?:case \w+\.Features\.\w+:)*return"Chrome"===\w+\.default\.name)/,
      'case $1:return!0;$2',
    );
  }

  if (!oldplunger) {
    // camera preview: autoplay needs muted, and play() before metadata rejects on modern browsers
    script = script.replaceAll(`n.play(),t(n)`, `n.muted=!0,n.onloadedmetadata=function(){n.play(),t(n)}`);

    if (forceP2P) {
      script = script.replaceAll(/.p2p=./g, `.p2p=true`);
    }

    // createObjectURL(MediaStream) was removed from browsers
    script = script.replaceAll(`.src=URL.createObjectURL(this._stream)`, `.srcObject=this._stream`);
    if (IS_FIREFOX) {
      script = script.replaceAll(
        `URL.revokeObjectURL(this._audioElement.src))`,
        `this._audioElement.srcObject = null)`,
      ); // firefox is very finnicky about these
    }
  }

  return script;
}

export function patchWebRTC() {
  patchScreenshare();

  const PC = window.RTCPeerConnection || window.webkitRTCPeerConnection || window.mozRTCPeerConnection;
  if (!PC || PC.prototype.__oldcordWebRTCPatched) return;

  const proto = PC.prototype;
  const origCreateOffer = proto.createOffer;
  const origSetLocalDescription = proto.setLocalDescription;

  proto.createOffer = function (...args) {
    ensureDefaultTransceivers(this);

    // legacy callback form: createOffer(success, failure, options)
    if (typeof args[0] === 'function') {
      const [success, failure, options] = args;
      return origCreateOffer.call(
        this,
        (desc) => success(mungeDescription(desc)),
        failure,
        options,
      );
    }

    // The client's fake remote can offer while the browser's own renegotiation is due, so it asks for
    // an offer in have-remote-offer, which throws. Wait for the answer to land instead.
    if (this.signalingState === 'have-remote-offer') {
      return new Promise((resolve) => {
        const onChange = () => {
          if (this.signalingState !== 'stable' && this.signalingState !== 'closed') return;
          this.removeEventListener('signalingstatechange', onChange);
          resolve();
        };
        this.addEventListener('signalingstatechange', onChange);
      }).then(() => origCreateOffer.apply(this, args).then(mungeDescription));
    }

    return origCreateOffer.apply(this, args).then(mungeDescription);
  };

  proto.setLocalDescription = function (desc, ...rest) {
    return origSetLocalDescription.call(this, mungeDescription(desc), ...rest);
  };

  patchRemoteDescriptions(proto);
  patchOnTrack(proto);
  patchTrackSwapping(proto);

  proto.__oldcordWebRTCPatched = true;
  console.info(`[Oldcord webrtc_compat ${VERSION}] RTCPeerConnection patched (${IS_FIREFOX ? 'firefox' : 'chromium'})`);
}

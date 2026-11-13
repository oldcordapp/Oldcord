package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media/oggwriter"
)

type RTCClient struct {
	ServerID             string
	ChannelID            string
	UserID               string
	SessionID            string
	Token                string
	ServerMute 			 bool
    ServerDeaf 			 bool
	Protocol             string
	AudioSSRC            uint32
	VideoSSRC            uint32
	lastPLITime			 time.Time
	RtxAudioSSRC         uint32 //when the SFU detects a sequence number jump, assign this to the last ssrc
	RtxVideoSSRC         uint32
	Video                bool
	VideoActive          bool // client last reported a non-zero video ssrc (op 12); guarded by mu
	SelfMute             bool
	SelfDeaf             bool
	masterWebRTCAudio    *MultiplexTrack
	masterWebRTCVideo    *MultiplexTrack
	Socket               *websocket.Conn
	udpSocket            *net.UDPConn
	mu                   sync.Mutex
	pc                   *webrtc.PeerConnection
	lastRTPArrival 		 time.Time
	lastSeq				 uint16
	udpAddr              *net.UDPAddr
	audioWebRTCPublished *PublishedWebRTCTrack
	videoWebRTCPublished *PublishedWebRTCTrack
	subscriptions        map[string]bool
	recorder             *oggwriter.OggWriter // Keep the writer alive here
	recorderMutex        sync.Mutex
	writeMu              sync.Mutex
}

type PublishedWebRTCTrack struct {
	track      *webrtc.TrackLocalStaticRTP
	ssrc       webrtc.SSRC // our "official" ssrc, what other clients see
	remoteSSRC webrtc.SSRC // the ssrc the browser actually sends with (what RTCP must target)
	stop       chan struct{}
}

// AnnouncedVideoSSRC is the video ssrc other clients should be told about: our official one while the
// client is sending video, 0 otherwise (0 makes the receiving client drop the user's video m-line).
func (c *RTCClient) AnnouncedVideoSSRC() uint32 {
	c.mu.Lock()
	defer c.mu.Unlock()

	if c.VideoActive {
		return c.VideoSSRC
	}

	return 0
}

// SSRCUpdatePayload is the op 12 that tells other clients which ssrcs belong to this user.
func (c *RTCClient) SSRCUpdatePayload() map[string]interface{} {
	return map[string]interface{}{
		"op": OpSSRCUpdate,
		"d": map[string]interface{}{
			"user_id":    c.UserID,
			"audio_ssrc": c.AudioSSRC,
			"video_ssrc": c.AnnouncedVideoSSRC(),
		},
	}
}

func NewRTCClient(userID string, serverID string, channelID string, sessionId string, token string, audio_ssrc uint32, video_ssrc uint32, video bool, socket *websocket.Conn) *RTCClient {
	return &RTCClient{
		ServerID:     serverID,
		UserID:       userID,
		SessionID:    sessionId,
		ChannelID:    channelID,
		Token:        token,
		Video:        video,
		Socket:       socket,
		AudioSSRC:    audio_ssrc,
		RtxAudioSSRC: audio_ssrc,
		VideoSSRC:    video_ssrc,
		RtxVideoSSRC: video_ssrc,
		lastPLITime:  time.Now(),
		Protocol:     "Unchosen",
	}
}

func (c *RTCClient) SafeWrite(v interface{}) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return wsjson.Write(context.Background(), c.Socket, v)
}

// setPublishedWebRTCTrack must be called with p.mu held. A browser can start a new ssrc for the same
// kind (e.g. after swapping the camera), so stop the forwarder of the track being replaced.
func (p *RTCClient) setPublishedWebRTCTrack(trackType string, pt *PublishedWebRTCTrack) {
	var old *PublishedWebRTCTrack

	if trackType == "audio" {
		old, p.audioWebRTCPublished = p.audioWebRTCPublished, pt
	} else {
		old, p.videoWebRTCPublished = p.videoWebRTCPublished, pt
	}

	if old != nil && old != pt {
		close(old.stop)
	}
}

func (c *RTCClient) Close() {
	c.recorderMutex.Lock()
	defer c.recorderMutex.Unlock()

	if c.recorder != nil {
		err := c.recorder.Close()
		if err != nil {
			fmt.Printf("Error closing recorder: %v\n", err)
		} else {
			fmt.Println("Recording saved and closed for user:", c.UserID)
		}
		c.recorder = nil
	}

	if c.pc != nil {
		c.pc.Close()
	}

	if c.audioWebRTCPublished != nil {
		close(c.audioWebRTCPublished.stop)
	}
	if c.videoWebRTCPublished != nil {
		close(c.videoWebRTCPublished.stop)
	}
}

func (c *RTCClient) HandleUDP(payload []byte, packetType string) {
	if c.ChannelID == "" {
		return // ignore raw udp packets if not assigned a channel id
	}

	packet := &rtp.Packet{}

	if err := packet.Unmarshal(payload); err != nil {
		fmt.Printf("Failed to unmarshal to RTP: %v\n", err)
		return
	}

	if packetType != "audio" {
		// video: no audio-cadence diagnostics or opus recording
		TryBroadcastUDP(packet, c.ChannelID, c.UserID, c.VideoSSRC, packetType)
		return
	}

	now := time.Now()

	if !c.lastRTPArrival.IsZero() {
		gap := now.Sub(c.lastRTPArrival)

		if gap > 35*time.Millisecond || gap < 5*time.Millisecond || packet.SequenceNumber != c.lastSeq+1 {
			fmt.Printf("[ingress] %s gap=%v seq=%d (expected %d)\n", c.UserID, gap, packet.SequenceNumber, c.lastSeq+1)
		}
	}

	c.lastRTPArrival = now
	c.lastSeq = packet.SequenceNumber

	if RecordAudio {
		//fmt.Printf("Debug: SSRC=%d, Seq=%d, PayloadLen=%d\n", packet.SSRC, packet.SequenceNumber, len(packet.Payload))

		c.recorderMutex.Lock()

		if c.recorder == nil {
			w, err := oggwriter.New(fmt.Sprintf("%s-sfu-out.ogg", c.UserID), 48000, 2)
			if err != nil {
				fmt.Printf("Failed to create ogg file: %v\n", err)
				c.recorderMutex.Unlock()
				return
			}
			c.recorder = w
			fmt.Println("Started recording for user:", c.UserID)
		}

		c.recorder.WriteRTP(packet)
		c.recorderMutex.Unlock()
	}

	ssrc := 0
	lastRTPMu.Lock()

	if packetType == "audio" {
		lastRTP[c.AudioSSRC] = time.Now().UnixMilli()
		ssrc = int(c.AudioSSRC)
	} else {
		lastRTP[c.VideoSSRC] = time.Now().UnixMilli()
		ssrc = int(c.VideoSSRC)
	}

	lastRTPMu.Unlock()

	TryBroadcastUDP(packet, c.ChannelID, c.UserID, uint32(ssrc), packetType)
}

func (c *RTCClient) SendSpeakingEvent(UserID string, SSRC uint32, speaking bool) {
	fmt.Println("Sending: ", speaking)

	err := c.SafeWrite(map[string]interface{}{
		"op": OpSpeaking,
		"d": map[string]interface{}{
			"user_id":  UserID,
			"ssrc":     SSRC,
			"speaking": speaking,
		},
	})
	if err != nil {
		fmt.Printf("Failed to send RTC speaking data to webrtc socket: %v\n", err)
		return
	}
}

func (c *RTCClient) SendUDP(p *rtp.Packet, SSRC uint32) {
	if c.udpSocket != nil {
		raw, err := p.Marshal()
		if err != nil {
			fmt.Printf("Failed to marshal RTP: %v\n", err)
			return
		}

		_, err = c.udpSocket.WriteToUDP(raw, c.udpAddr)
		if err != nil {
			fmt.Printf("Failed to send RTP packet: %v\n", err)
			return
		}
	}
}

// SubscribeToExistingTracks runs once this client's PeerConnection is up: it subscribes the client to
// every webrtc user already in the channel and tells it their ssrcs (op 12), so it builds m-lines for
// them. Without this, someone joining late never receives users who started publishing before them.
func (c *RTCClient) SubscribeToExistingTracks() {
	clientsMu.RLock()
	var others []*RTCClient
	for _, other := range clients {
		// udp users too (bots): their media goes out under the official ssrcs announced here
		if other.UserID != c.UserID && other.ChannelID == c.ChannelID && (other.Protocol == "webrtc" || other.Protocol == "udp") {
			others = append(others, other)
		}
	}
	clientsMu.RUnlock()

	for _, other := range others {
		c.mu.Lock()
		c.subscriptions[other.UserID+"_audio"] = true
		c.subscriptions[other.UserID+"_video"] = true
		c.mu.Unlock()

		c.SafeWrite(other.SSRCUpdatePayload())

		if other.AnnouncedVideoSSRC() != 0 {
			log.Printf("Subscribed new client %s to existing video from %s", c.UserID, other.UserID)
			go other.RequestKeyFrameBurst() // the new viewer can't decode anything until the next keyframe
		}
	}
}

// RequestKeyFrame asks this client's browser for a new VP8 keyframe (PLI). Viewers need one to start
// decoding, so this is sent whenever someone subscribes and whenever a viewer reports picture loss.
func (c *RTCClient) RequestKeyFrame() {
	c.mu.Lock()
	now := time.Now()

	if now.Sub(c.lastPLITime) < time.Second || c.videoWebRTCPublished == nil || c.pc == nil {
		c.mu.Unlock()
		return
	}

	c.lastPLITime = now
	// the PLI has to name the ssrc the browser sends with, not our rewritten official one
	mediaSSRC := uint32(c.videoWebRTCPublished.remoteSSRC)
	pc := c.pc
	c.mu.Unlock()

	// "Someone needs a full frame right fucking now."
	err := pc.WriteRTCP([]rtcp.Packet{
		&rtcp.PictureLossIndication{MediaSSRC: mediaSSRC},
	})
    if err != nil {
        fmt.Printf("Error sending PLI: %v\n", err)
    }
}

// Viewer PLIs/FIRs never reach us: MultiplexTrack sends with the publisher's official ssrc, and pion
// only routes RTCP to a sender whose own ssrc it names (the rest is dropped as "unhandled RTCP").
// So the server has to supply keyframes itself.

// RequestKeyFrameBurst covers the renegotiation gap after op 12: viewers only add the m-line for a
// publisher's ssrc a moment after being told about it, and any keyframe sent before that is lost.
func (c *RTCClient) RequestKeyFrameBurst() {
	for _, d := range []time.Duration{0, 1100 * time.Millisecond, 2200 * time.Millisecond, 4 * time.Second} {
		time.AfterFunc(d, c.RequestKeyFrame)
	}
}

// periodicKeyFrames is the loss recovery: while the video track is published, ask for a keyframe
// every few seconds so a viewer that dropped packets (or joined mid-stream) recovers on its own.
func (c *RTCClient) periodicKeyFrames(stop <-chan struct{}) {
	ticker := time.NewTicker(3 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			c.RequestKeyFrame()
		}
	}
}

func (c *RTCClient) SetupPC(sdpFragment string, codecs []Codec) {
	if c.pc != nil {
		return
	}

	log.Println("NEW PEER CONNECTION")

	pc, err := webrtcAPI.NewPeerConnection(webrtc.Configuration{})

	if err != nil {
		fmt.Println("failed to make new pc ")
		return
	}

	opusType := 0
	videoType := 0
	videoBitrate := 2500
	opusBitrate := 64

	for _, codec := range codecs {
        if codec.Type == "audio" && (strings.ToLower(codec.Name) == "opus") {
            opusType = int(codec.PayloadType)
        } else if codec.Type == "video" && (strings.ToLower(codec.Name) == "vp8") {
            videoType = int(codec.PayloadType)
        }
    }

	// The codecs list may name only some codecs (or none, on 2017 builds), so fill each missing payload
	// type from the SDP on its own. Skipping this whenever opus was listed left such clients without a
	// video track, so they never received anyone's camera.
	if opusType == 0 || videoType == 0 {
        lines := strings.Split(sdpFragment, "\n")
        for _, line := range lines {
            if opusType == 0 && strings.Contains(line, "opus/48000") {
                parts := strings.Split(line, " ")
                if len(parts) > 0 {
                    ptStr := strings.TrimPrefix(parts[0], "a=rtpmap:")
                    if pt, err := strconv.Atoi(ptStr); err == nil {
                        opusType = pt
                        log.Printf("Legacy Client: Extracted Opus Payload Type %d from SDP", pt)
                    }
                }
            }
            if videoType == 0 && strings.Contains(line, "VP8/90000") {
                 parts := strings.Split(line, " ")
                 if len(parts) > 0 {
                    ptStr := strings.TrimPrefix(parts[0], "a=rtpmap:")
                    if pt, err := strconv.Atoi(ptStr); err == nil {
                        videoType = pt
                    }
                 }
            }
        }
    }

	log.Printf("Client %s codecs: opus pt %d, vp8 pt %d (%d listed in select_protocol)", c.UserID, opusType, videoType, len(codecs))
	if videoType == 0 {
		log.Printf("Client %s offered no VP8: it can't send or receive video", c.UserID)
	}

	legacyAnswer := strings.Contains(sdpFragment, "v=")

	if opusType != 0 && c.AudioSSRC != 0 {
		masterAudio := NewMultiplexTrack(webrtc.RTPCodecTypeAudio, "audio", c.UserID, webrtc.SSRC(c.AudioSSRC), !legacyAnswer)

		audioSender, err := pc.AddTrack(masterAudio)
		if err != nil {
			fmt.Printf("AddTrack audio: %v\n", err)
			return
		}

		go drainRTCP(audioSender) // RTCP must be read for the interceptors (reports, TWCC) to work

		c.masterWebRTCAudio = masterAudio
	}

	if videoType != 0 && c.VideoSSRC != 0 {
		masterVideo := NewMultiplexTrack(webrtc.RTPCodecTypeVideo, "video", c.UserID, webrtc.SSRC(c.VideoSSRC), !legacyAnswer)

		videoSender, err := pc.AddTrack(masterVideo)
		if err != nil {
			fmt.Printf("AddTrack video: %v\n", err)
			return
		}

		// viewers send PLI/FIR on this sender when they lose the picture; pass it on to the publisher
		go forwardKeyFrameRequests(videoSender)

		c.masterWebRTCVideo = masterVideo
	}

	log.Printf("Client %s flow: fullSDP=%v", c.UserID, legacyAnswer)

	c.subscriptions = make(map[string]bool)
	c.pc = pc

	c.setupOnWebRTCTrack()

	pc.OnICEConnectionStateChange(func(state webrtc.ICEConnectionState) {
		log.Printf("Client %s ICE state: %s", c.UserID, state.String())
	})

	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		log.Printf("Client %s peer connection state: %s", c.UserID, state.String())
		if state == webrtc.PeerConnectionStateConnected {
			fmt.Printf("Client %s peer connection state: CONNECTED.\n", c.UserID)
		}
	})

	log.Printf("Client %s joined", c.ServerID)

	// The offer we hand Pion stands in for *this client's* SDP, so it only describes what the client
	// sends: one audio and one video section, with no a=ssrc lines. It is the same for every browser.
	// Unified plan vs plan-b is purely the browser's business: the 2017 client builds its own remote
	// description (one m-line per remote SSRC on the unified path) and the browser demuxes our
	// MultiplexTrack output by SSRC, so nothing about that layout reaches Pion.
	//
	// Other users' SSRCs must NOT be declared here. They never arrive from this client, and since we
	// don't negotiate the MID header extension, Pion can only bind the client's real (browser-chosen,
	// undeclared) SSRC through handleUndeclaredSSRC, which refuses any section that has a=ssrc lines.
	// That used to break uploads for everyone who joined after the first webrtc user.
	fullOffer := generateSessionDescription(
		false,
		"offer",
		sdpFragment,
		"sendrecv",
		opusType,
		opusBitrate,
		videoType,
		videoBitrate,
		nil,
		// video section is live when this client publishes video (VP8, same codec as the client offers)
		c.masterWebRTCVideo != nil,
	)

	fmt.Printf("%s\n", fullOffer)

	offer := webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer,
		SDP:  fullOffer,
	}

	if err := c.pc.SetRemoteDescription(offer); err != nil {
		fmt.Printf("Pion Error Detail: %v\n", err)
		return
	}

	answer, err := c.pc.CreateAnswer(nil)
	if err != nil {
		fmt.Printf("failed to create answer: %v\n", err)
		return
	}
	if err = c.pc.SetLocalDescription(answer); err != nil {
		fmt.Printf("failed to set local description: %v\n", err)
		return
	}

	gatherComplete := webrtc.GatheringCompletePromise(c.pc)
	<-gatherComplete

	pionSDP := c.pc.LocalDescription().SDP

	fmt.Printf("Answer: %s\n", pionSDP)

	answerResp := makeAnswer(pionSDP, IP, Port, legacyAnswer)

	if answerResp == "" {
		c.Close()
		c.Socket.Close(websocket.StatusAbnormalClosure, "Failed to generate answer. Piss off.")
		return
	}

	c.SafeWrite(map[string]interface{}{
		"op": OpAnswer,
		"d": map[string]interface{}{
			"sdp":         answerResp,
			"audio_codec": "opus",
			"video_codec": "VP8",
		},
	})

	c.SubscribeToExistingTracks()
}

func drainRTCP(sender *webrtc.RTPSender) {
	buf := make([]byte, 1500)
	for {
		if _, _, err := sender.Read(buf); err != nil {
			return
		}
	}
}

// forwardKeyFrameRequests reads RTCP from a viewer's outgoing video sender. MultiplexTrack keeps each
// publisher's official ssrc on the wire, so a PLI/FIR's media ssrc tells us whose stream it is for.
func forwardKeyFrameRequests(sender *webrtc.RTPSender) {
	for {
		packets, _, err := sender.ReadRTCP()
		if err != nil {
			return
		}

		for _, p := range packets {
			var ssrcs []uint32

			switch pkt := p.(type) {
			case *rtcp.PictureLossIndication:
				ssrcs = append(ssrcs, pkt.MediaSSRC)
			case *rtcp.FullIntraRequest:
				for _, e := range pkt.FIR {
					ssrcs = append(ssrcs, e.SSRC)
				}
			}

			for _, ssrc := range ssrcs {
				if publisher := FindClientByVideoSSRC(ssrc); publisher != nil {
					go publisher.RequestKeyFrame()
				}
			}
		}
	}
}

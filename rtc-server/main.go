package main

import (
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"strings"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/joho/godotenv"
	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/logging"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

type SpeakingState struct {
	lastSent int64
	speaking bool
}

var RecordAudio = false

var (
	pendingSessions = make(map[string]SyncData)
	sessionMu       sync.RWMutex
	clients         = make(map[string]*RTCClient)
	resumableClients = make(map[string]*RTCClient)
    resumableMu      sync.Mutex
	rooms 			= make(map[string]*VoiceRoom)
	roomsMu 		sync.RWMutex
	rateLimits      = make(map[string]int64)
	lastRTP         = make(map[uint32]int64)
	lastRTPMu       sync.RWMutex
	speakingState   = make(map[uint32]*SpeakingState)
	speakingStateMu sync.RWMutex
	rateLimitsMu    sync.RWMutex
	clientsMu       sync.RWMutex
	RTC_SECRET_KEY  string
	IP              string
	TestMode        bool
	Port            int
	UDPPort         int
	webrtcAPI       *webrtc.API
	PublicIP        bool
)

func VerifyConnection(serverId string, userId string, sessionId string, token string) (SyncData, bool) {
	sessionMu.RLock()
	defer sessionMu.RUnlock()

	for k, v := range pendingSessions {
		if k == token {
			return v, true
		}
	}

	return SyncData{}, false
}

func AddClient(client *RTCClient) {
	clientsMu.Lock()
	if old, ok := clients[client.UserID]; ok && old != client {
		// one entry per user: the old session's ssrcs stop being recognised from here on
		log.Printf("User %s identified again: replacing session (audio %d, video %d) with (audio %d, video %d)",
			client.UserID, old.AudioSSRC, old.VideoSSRC, client.AudioSSRC, client.VideoSSRC)
	}
	clients[client.UserID] = client
	clientsMu.Unlock()
}

// unknownSSRCLogged rate-limits the "UDP RTP for unknown SSRC" log: once per ssrc per 10 seconds
var unknownSSRCLogged = map[uint32]time.Time{}

func logUnknownUDPSSRC(ssrc uint32, from *net.UDPAddr) {
	if t, ok := unknownSSRCLogged[ssrc]; ok && time.Since(t) < 10*time.Second {
		return
	}
	unknownSSRCLogged[ssrc] = time.Now()

	owner := "nobody"
	clientsMu.RLock()
	for _, c := range clients {
		if c.udpAddr != nil && from != nil && c.udpAddr.String() == from.String() {
			owner = fmt.Sprintf("%s's udp address (it should use audio %d / video %d)", c.UserID, c.AudioSSRC, c.VideoSSRC)
		}
	}
	clientsMu.RUnlock()

	log.Printf("UDP RTP for unknown SSRC %d from %v, which is %s (logged every 10s)", ssrc, from, owner)
}

func RemoveClient(userID string) {
	clientsMu.Lock()
	delete(clients, userID)
	clientsMu.Unlock()
}

func FindClientBySSRC(ssrc uint32) *RTCClient {
	clientsMu.RLock()
	defer clientsMu.RUnlock()
	for _, v := range clients {
		if v.AudioSSRC == ssrc {
			return v
		}
	}

	return nil
}

func FindClientByVideoSSRC(video_ssrc uint32) *RTCClient {
	clientsMu.RLock()
	defer clientsMu.RUnlock()
	for _, v := range clients {
		if v.VideoSSRC == video_ssrc {
			return v
		}
	}

	return nil
}

func TryBroadcastUDP(p *rtp.Packet, channelId string, senderID string, senderSSRC uint32, packetType string) {
	var officialSSRC uint32
    clientsMu.RLock()
    senderClient, exists := clients[senderID]
    clientsMu.RUnlock()

	if !exists || senderClient.ChannelID == "" || senderClient.ChannelID != channelId {
        return // drop packets from users who are ghosts (WTF)
    }

	if senderClient.SelfMute || senderClient.ServerMute {
        return 
    }

    if packetType == "audio" {
        officialSSRC = senderClient.AudioSSRC
    } else {
        officialSSRC = senderClient.VideoSSRC
    }

	now := time.Now().UnixMilli()
    var shouldSendSpeaking bool

	speakingStateMu.Lock()
    state, exists := speakingState[officialSSRC]

    if !exists {
        state = &SpeakingState{}
        speakingState[officialSSRC] = state
    }

	state.speaking = true

    // video packets must not drive speaking: clients take op 5's ssrc as the user's *audio* ssrc
    if packetType == "audio" && now-state.lastSent > 500 {
        shouldSendSpeaking = true
        state.lastSent = now
    }
    if packetType != "audio" {
        state.speaking = false
    }
    speakingStateMu.Unlock()

    clientsMu.RLock()

	for _, client := range clients {
		if client.ChannelID != channelId || client.UserID == senderID {
			continue
		}

		if client.SelfDeaf || client.ServerDeaf {
			continue
		}

		out := p.Clone()
		out.SSRC = officialSSRC

		switch client.Protocol {
			case "webrtc":
				if packetType == "audio" && client.masterWebRTCAudio != nil {
					client.masterWebRTCAudio.WriteRTP(out)
				} else if packetType == "video" && client.masterWebRTCVideo != nil {
					client.masterWebRTCVideo.WriteRTP(out)
				}
			case "udp":
				client.SendUDP(out, officialSSRC)
		}

		if shouldSendSpeaking {
			go client.SendSpeakingEvent(senderID, officialSSRC, true)
		}
	}
	clientsMu.RUnlock()
}

//So voice (2015* - 2018) works like this * - Depends as webrtc-p2p was only added in Jan 31 2017 and removed sometime in 2019 or so.
//Client joins the vc -> Sends an Identify payload & Select Protocol with these options, webrtc-p2p, udp, webrtc.
//The RTC Server initializes their connection, makes a new voice room (if one is not present for the channel currently), or assigns them an existing one.
//Afterwards, the server sends a ready payload, with information about the webrtc SFU ip & port or undelying UDP server & port.
//Shortly thereafter, if the Client chose webrtc, there would be an answer exchanged back from the SFU - outlining the ICE candidates, and DTLS fingerprint, etc. And what codecs, etc the server supports.
//The client would then send an OP 5 with their SSRC whenever they're speaking (And yes, even though UDP Has no use for SSRCs, they are assigned one anyways - and it tracks their connection, etc props on the RTC server)
//When the client does speak, it must send encrypted RTP (Real Time Transfer Protocol) packets with the appropriate codec & encryption method. WebRTC does this under the hood with SRTP.
//Now the problem is, we must handle both WebRTC clients and raw UDP clients, to do this - we can hook the onTrack method of the pion webrtc connection. And get the raw SRTP, decrypt, translate and forward it to other raw UDP clients in the current room.
//For the other way around, we can just transform the RTP -> decrypt it (if encrypted of course) and pass it to pion with create local track, then forward that to other webrtc clients in the room.

func generateSSRC() uint32 {
	var b [4]byte
	_, err := rand.Read(b[:])
	if err != nil {
		panic(err) // or handle properly
	}
	return binary.BigEndian.Uint32(b[:])
}

func handleIdentify(msgD json.RawMessage, c *websocket.Conn, currentUserID *string) {
	var d Identify

	if err := json.Unmarshal(msgD, &d); err != nil {
		fmt.Println("Identify Unmarshal error:", err)
		return
	}

	sessionData, ok := VerifySession(d.Token)

	if (sessionData.ServerID != d.ServerID || sessionData.UserID != d.UserID || sessionData.SessionID != d.SessionID) && !TestMode {
		fmt.Printf("User %s tried to force their way in with an invalid matching session ID & Token from the gateway server. They have been blocked.\n", d.UserID)
		c.Close(4004, "Authentication failed")
		return
	}

	if !ok && !TestMode {
		fmt.Printf("User %s tried to force their way in with an invalid matching session ID & Token from the gateway server. They have been blocked.\n", d.UserID)
		c.Close(4004, "Authentication failed")
		return
	}

	channelID := ""
	serverID := d.ServerID

	if ok {
		channelID = sessionData.ChannelID
	} else if d.ChannelID != "" {
		channelID = d.ChannelID
	}

	if d.ServerID == "" {
		serverID = channelID
	} // ??

	fmt.Printf("User %s verified for server %s -> channel %s\n", d.UserID, d.ServerID, channelID)

	audio_ssrc := generateSSRC()
	video_ssrc := generateSSRC()

	client := NewRTCClient(d.UserID, serverID, channelID, d.SessionID, d.Token, audio_ssrc, video_ssrc, d.Video, c)

	if currentUserID != nil {
		*currentUserID = d.UserID
	}

	rateLimits[*currentUserID] = time.Now().Local().UnixMilli()

	AddClient(client)

	fmt.Printf("User %s added to active clients.\n", client.UserID)

	client.SafeWrite(map[string]interface{}{
		"op": OpReady,
		"d": map[string]interface{}{
			"ssrc": audio_ssrc,
			// not in the original protocol; lets udp clients (bots) publish video under the ssrc we announce
			"video_ssrc": video_ssrc,
			"ip":   IP,
			"port": UDPPort,
			"modes": []string{
				"xsalsa20_poly1305",
				"plain",
			},
			"heartbeat_interval": 41250,
		},
	})

	//CheckAndForwardExistingTracks(client.ServerID, client.UserID)
}

// subscribeAndNotifyOthers runs when a publisher's track starts arriving: every webrtc client in the
// same channel gets subscribed and told the publisher's ssrcs (op 12). Video always re-announces, since
// it can be toggled on and off while the subscription stays.
func subscribeAndNotifyOthers(subKey string, userID string, isVideo bool) {
	clientsMu.RLock()
	publisher := clients[userID]
	var others []*RTCClient
	if publisher != nil {
		for _, other := range clients {
			if other.Protocol == "webrtc" && other.UserID != userID && other.ChannelID == publisher.ChannelID {
				others = append(others, other)
			}
		}
	}
	clientsMu.RUnlock()

	if publisher == nil {
		return
	}

	payload := publisher.SSRCUpdatePayload()

	for _, other := range others {
		other.mu.Lock()
		alreadySubscribed := other.subscriptions[subKey]
		other.subscriptions[subKey] = true
		other.mu.Unlock()

		if !alreadySubscribed || isVideo {
			other.SafeWrite(payload)
		}
	}

	if isVideo && len(others) > 0 {
		publisher.RequestKeyFrameBurst()
	}
}

// debug: fan-out skips logged once per (track, viewer)
var skipLogged sync.Map

func (c *RTCClient) setupOnWebRTCTrack() {
	c.pc.OnTrack(func(remoteTrack *webrtc.TrackRemote, receiver *webrtc.RTPReceiver) {
		var ssrc uint32
		var trackType string
		if remoteTrack.Kind() == webrtc.RTPCodecTypeAudio && strings.EqualFold(remoteTrack.Codec().MimeType, webrtc.MimeTypeOpus) {
			trackType = "audio"
			ssrc = c.AudioSSRC
		} else if remoteTrack.Kind() == webrtc.RTPCodecTypeVideo && strings.EqualFold(remoteTrack.Codec().MimeType, webrtc.MimeTypeVP8) {
			trackType = "video"
			ssrc = c.VideoSSRC
		} else {
			log.Printf("Client %s started publishing unknown track type %s", c.UserID, remoteTrack.Codec().MimeType)
			return
		}

		//ssrc := webrtc.SSRC(remoteTrack.SSRC())

		pt := &PublishedWebRTCTrack{
			ssrc:       webrtc.SSRC(ssrc),
			remoteSSRC: remoteTrack.SSRC(),
			stop:       make(chan struct{}),
		}

		c.mu.Lock()
		c.setPublishedWebRTCTrack(trackType, pt)
		if trackType == "video" {
			c.VideoActive = true // media is flowing, whatever op 12 said
		}
		c.mu.Unlock()

		log.Printf("Client %s started publishing %s (SSRC: %d, browser SSRC: %d)", c.UserID, trackType, ssrc, remoteTrack.SSRC())

		subKey := c.UserID + "_" + trackType

		go subscribeAndNotifyOthers(subKey, c.UserID, trackType == "video")
		if trackType == "video" {
			go c.periodicKeyFrames(pt.stop)
		}
		// Forward RTP packets to all subscribed peers
		go func() {

			for {
				select {
				case <-pt.stop:
					return
				default:
				}

				rtpPkt, _, readErr := remoteTrack.ReadRTP()
				if readErr != nil {
					log.Printf("Track read error for %s/%s: %v", c.UserID, trackType, readErr)
					return
				}

				if c.SelfMute || c.ServerMute {
					continue
				}

				rtpPkt.SSRC = ssrc

				if trackType == "audio" {
					now := time.Now().UnixMilli()
					
					lastRTPMu.Lock()
					lastRTP[uint32(ssrc)] = now
					lastRTPMu.Unlock()

					speakingStateMu.Lock()
					state, exists := speakingState[uint32(ssrc)]
					if !exists {
						state = &SpeakingState{}
						speakingState[uint32(ssrc)] = state
					}
					state.speaking = true
					state.lastSent = now
					speakingStateMu.Unlock()
				}

				//rtpPkt.SSRC = uint32(ssrc)

				// Fan-out to all subscribers

				lastRTPMu.Lock()
				lastRTP[uint32(ssrc)] = time.Now().UnixMilli()
				lastRTPMu.Unlock()

				clientsMu.RLock()
				for _, other := range clients {
					if other.UserID == c.UserID || other.ChannelID != c.ChannelID {
						continue
					}

					if other.SelfDeaf || other.ServerDeaf {
						continue
					}

					other.mu.Lock()
					isSubscribed := other.subscriptions[subKey]
					var masterTrack *MultiplexTrack
					if trackType == "audio" {
						masterTrack = other.masterWebRTCAudio
					} else {
						masterTrack = other.masterWebRTCVideo
					}
					other.mu.Unlock()

					if other.Protocol == "webrtc" && (!isSubscribed || masterTrack == nil) {
						if _, seen := skipLogged.LoadOrStore(subKey+">"+other.UserID, true); !seen {
							log.Printf("[fanout] not sending %s to %s (subscribed=%v, track=%v)", subKey, other.UserID, isSubscribed, masterTrack != nil)
						}
					}

					if isSubscribed && masterTrack != nil && other.Protocol == "webrtc" {
						if writeErr := masterTrack.WriteRTP(rtpPkt); writeErr != nil {
							// don't spam on closed channels
							//log.Printf("Track write error to subscriber %s: %v", other.UserID, writeErr)
						}
					}

					if other.Protocol == "udp" {
						other.SendUDP(rtpPkt, uint32(ssrc))
					}

				}
				clientsMu.RUnlock()
			}
		}()
	})
}

func GetWebRTCP2PPeers(exclusionId string) []string {
	clientsMu.RLock()
	defer clientsMu.RUnlock()

	outPeers := make([]string, 0)

	for _, client := range clients {
		if client.UserID != exclusionId && client.Protocol == "webrtc-p2p" {
			outPeers = append(outPeers, client.UserID)
		}
	}

	return outPeers
}

func handleSelectProtocol(msgD json.RawMessage, c *websocket.Conn, currentUserID string) {
	var payload SelectProtocol

	if err := json.Unmarshal(msgD, &payload); err != nil {
		fmt.Println("SelectProtocol Unmarshal error:", err)
		return
	}

	clientsMu.RLock()
	client := clients[currentUserID]
	clientsMu.RUnlock()

	if client.Protocol != "Unchosen" {
		c.Close(4005, "Already authenticated")
		client.Close()
		return
	}

	if payload.Protocol == "udp" || payload.Protocol == "webrtc" || payload.Protocol == "webrtc-p2p" {
		client.Protocol = payload.Protocol
	}

	switch payload.Protocol {
	case "udp":
		var udpInfo UDPData

		if err := json.Unmarshal(payload.Data, &udpInfo); err != nil {
			fmt.Println("SelectProtocol (UDP) Unmarshal error: ", err)
			return
		}

		if udpInfo.Mode != "plain" {
			fmt.Printf("Unsupported UDP encryption mode: %s\n", udpInfo.Mode)
			return
		}

		client.SafeWrite(map[string]interface{}{
			"op": OpAnswer,
			"d": map[string]interface{}{
				"mode":       "plain",
				"secret_key": nil,
			},
		})
	case "webrtc":
		var sdp string

		if err := json.Unmarshal(payload.Data, &sdp); err != nil {
			fmt.Println("Error parsing initial client offer: ", err)
			return
		}

		sdpFragment := payload.SDP

		if sdpFragment == "" {
			sdpFragment = sdp
		}

		go client.SetupPC(sdpFragment, payload.Codecs)
	case "webrtc-p2p":
		peers := GetWebRTCP2PPeers(currentUserID)

		client.SafeWrite(map[string]interface{}{
			"op": OpAnswer,
			"d": map[string]interface{}{
				"peers": peers,
			},
		})
	default:
		c.Close(4012, "Unknown protocol")
		client.Close()
		return
	}
}

func handleResume(msgD json.RawMessage, c *websocket.Conn, currentUserID *string) {
	var d Resume

	if err := json.Unmarshal(msgD, &d); err != nil {
		fmt.Println("Resume Unmarshal error:", err)
		return
	}

	resumableMu.Lock()
	client, exists := resumableClients[d.SessionID]
	resumableMu.Unlock()

	if !exists || client.Token != d.Token || client.ServerID != d.ServerID {
		c.Close(4004, "Session expired")
		return
	}

	client.mu.Lock()

	if client.Socket != nil {
		client.Socket.Close(websocket.StatusNormalClosure, "Resumed on new connection")
	}

	client.Socket = c
	client.mu.Unlock()

	*currentUserID = client.UserID

	err := client.SafeWrite(map[string]interface{}{
		"op": OpResumed,
		"d":  map[string]interface{}{},
	})

	if err != nil {
		fmt.Printf("Failed to write OpResumed: %v\n", err)
		return
	}

	fmt.Printf("User %s successfully resumed\n", client.UserID)
}

func handleSignal(msgD json.RawMessage, currentUserID string) {
	var payload Signal

	if err := json.Unmarshal(msgD, &payload); err != nil {
		fmt.Println("Signal Unmarshal error:", err)
		return
	}

	clientsMu.RLock()
	defer clientsMu.RUnlock()
	recipient := clients[payload.UserID]

	if recipient == nil || recipient.Protocol != "webrtc-p2p" {
		fmt.Printf("Couldn't forward webrtc-p2p signal to %s\n", payload.UserID)
		return
	}

	payload.UserID = currentUserID

	forwarded := map[string]interface{}{
		"op": OpSignal,
		"d":  payload,
	}

	err := recipient.SafeWrite(forwarded)
	if err != nil {
		fmt.Printf("Failed to forward webrtc-p2p signal: %v\n", err)
		return
	}

	fmt.Printf("Forwarded webrtc-p2p signal from %s -> %s\n", currentUserID, recipient.UserID)
}

func handleSSRCUpdate(msgD json.RawMessage, currentUserID string) {
	var payload SSRCUpdate

	if err := json.Unmarshal(msgD, &payload); err != nil {
		fmt.Printf("SSRC Update error: %v\n", err)
		return
	}

	clientsMu.RLock()
	client := clients[currentUserID]
	clientsMu.RUnlock()

	// udp clients (e.g. bots) can publish video too: they send with our official video ssrc
	if client == nil || (client.Protocol != "webrtc" && client.Protocol != "udp") {
		return
	}

	// The client reports its *browser* ssrcs here; we only care whether video is on (non-zero) or off.
	// Others are always told our official ssrcs, which is what MultiplexTrack puts on the wire.
	client.mu.Lock()
	wasActive := client.VideoActive
	client.VideoActive = payload.VideoSSRC != 0
	client.mu.Unlock()

	log.Printf("Client %s video %v -> %v (browser video ssrc %d)", client.UserID, wasActive, payload.VideoSSRC != 0, payload.VideoSSRC)

	update := client.SSRCUpdatePayload()

	clientsMu.RLock()
	var others []*RTCClient
	for _, other := range clients {
		if other.ChannelID == client.ChannelID && other.UserID != client.UserID {
			others = append(others, other)
		}
	}
	clientsMu.RUnlock()

	for _, other := range others {
		other.SafeWrite(update)
	}

	if !wasActive && payload.VideoSSRC != 0 {
		go client.RequestKeyFrameBurst() // no-op until the video track has actually arrived
	}
}

func StartSpeakingMonitor() {
	ticker := time.NewTicker(150 * time.Millisecond)
	for range ticker.C {
		now := time.Now().UnixMilli()

		speakingStateMu.Lock()
		for ssrc, state := range speakingState {
			if state.speaking && (now - state.lastSent > 500) {
				state.speaking = false

				speakerClient := FindClientBySSRC(ssrc)
				if speakerClient != nil {
					clientsMu.RLock()
					for _, other := range clients {
						if other.ChannelID == speakerClient.ChannelID && other.UserID != speakerClient.UserID && !other.SelfDeaf && !other.ServerDeaf {
							other.SendSpeakingEvent(speakerClient.UserID, ssrc, false)
						}
					}
					clientsMu.RUnlock()
				}
			}
		}
		speakingStateMu.Unlock()
	}
}


func handleSpeaking(msgD json.RawMessage, c *websocket.Conn, currentUserID string) {
	var payload Speaking

	if err := json.Unmarshal(msgD, &payload); err != nil {
		fmt.Println("Speaking Unmarshal error:", err)
		return
	}

	clientsMu.RLock()
	client := clients[currentUserID]
	clientsMu.RUnlock()

	if client == nil || client.Protocol == "Unchosen" || client.ChannelID == "" {
		//how?
		c.Close(4003, "Not authenticated")
		if client != nil {
			client.Close()
		}
		return
	}

	if client.SelfMute || client.ServerMute {
		return //dont dispatch speaking packets from those who describe themselves as "muted"
	}

	now := time.Now().UnixMilli()
	rateLimitsMu.Lock()
	rateLimits[currentUserID] = now
	rateLimitsMu.Unlock()

	lastRTPMu.Lock()
	lastRTP[payload.SSRC] = time.Now().UnixMilli()
	lastRTPMu.Unlock()

	speakingStateMu.Lock()
	state, exists := speakingState[payload.SSRC]
	if !exists {
		state = &SpeakingState{}
		speakingState[payload.SSRC] = state
	}
	state.speaking = true
	state.lastSent = now
	speakingStateMu.Unlock()

	for _, other := range clients {
		if other.ChannelID == client.ChannelID && other.AudioSSRC != client.AudioSSRC && !other.SelfDeaf && !other.ServerDeaf {
			other.SendSpeakingEvent(client.UserID, client.AudioSSRC, true)
		}
	}
}

func handleSignaling(writer http.ResponseWriter, request *http.Request) {
	c, err := websocket.Accept(writer, request, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})

	if err != nil {
		fmt.Println("Failed to accept client: ", err)
		return
	}

	defer c.Close(websocket.StatusInternalError, "Connection Closed")

	var currentUserID string

	defer func() {
		if currentUserID != "" {
			clientsMu.Lock()
			client, exists := clients[currentUserID]
			if exists {
				resumableMu.Lock()
				resumableClients[client.SessionID] = client
				resumableMu.Unlock()

				go func(sessionId string, targetUser string) {
					time.Sleep(30 * time.Second)
					resumableMu.Lock()
					defer resumableMu.Unlock()
					//They never resumed. Let's kill them. right fucking now.
					if storedClient, ok := resumableClients[sessionId]; ok && storedClient.Socket == c {
						storedClient.Close()
						RemoveClient(targetUser)
						delete(resumableClients, sessionId)
						fmt.Printf("Session %s expired and was removed from the clients pool.\n", sessionId)
					}
				}(client.SessionID, currentUserID)
			}
			clientsMu.Unlock()
		}
	}()

	ctx := request.Context()

	wsjson.Write(ctx, c, map[string]interface{}{
		"op": OpHello,
		"d": map[string]interface{}{
			"heartbeat_interval": 41250,
		},
	})

	for {
		var msg struct {
			Op int             `json:"op"`
			D  json.RawMessage `json:"d"`
		}

		err := wsjson.Read(ctx, c, &msg)
		if err != nil {
			if websocket.CloseStatus(err) != -1 {
				return
			}

			fmt.Println("Read error:", err)
			return
		}

		switch msg.Op {
		case int(OpIdentify):
			handleIdentify(msg.D, c, &currentUserID)
		case int(OpHeartbeat):
			wsjson.Write(ctx, c, map[string]interface{}{
				"op": OpHeartbeatAck,
				"d":  msg.D,
			})
		case int(OpSelectProtocol):
			handleSelectProtocol(msg.D, c, currentUserID)
		case int(OpSignal):
			handleSignal(msg.D, currentUserID)
		case int(OpSpeaking):
			handleSpeaking(msg.D, c, currentUserID)
		case int(OpSSRCUpdate):
			handleSSRCUpdate(msg.D, currentUserID)
		}
	}
}

func AddSession(data SyncData) {
	sessionMu.Lock()
	pendingSessions[data.Token] = data
	sessionMu.Unlock()
}

func VerifySession(token string) (SyncData, bool) {
	sessionMu.RLock()
	data, exists := pendingSessions[token]
	sessionMu.RUnlock()

	return data, exists
}

func handleSync(writer http.ResponseWriter, request *http.Request) {
	if RTC_SECRET_KEY == "" || request.Header.Get("Authorization") != "Bearer "+RTC_SECRET_KEY {
		http.Error(writer, "Unauthorized", http.StatusUnauthorized)
		return
	}

	var data SyncData
	if err := json.NewDecoder(request.Body).Decode(&data); err != nil {
		return
	}

	AddSession(data)
	writer.WriteHeader(http.StatusOK)
	fmt.Printf("Authorized new user: %s to join vc in %s with %s\n", data.UserID, data.ServerID, data.Token)
}

func handleInternalUpdate(writer http.ResponseWriter, request *http.Request) {
	if RTC_SECRET_KEY == "" || request.Header.Get("Authorization") != "Bearer "+RTC_SECRET_KEY {
		http.Error(writer, "Unauthorized", http.StatusUnauthorized)
		return
	}

	var data UpdateSyncData
	if err := json.NewDecoder(request.Body).Decode(&data); err != nil {
		http.Error(writer, "Bad Request", http.StatusBadRequest)
		return
	}

	clientsMu.Lock()
	for _, client := range clients {
		if client.UserID == data.UserID && client.ServerID == data.ServerID {
			client.mu.Lock()
			client.ServerMute = data.Mute
			client.ServerDeaf = data.Deaf
			client.mu.Unlock()
			fmt.Printf("Updated server mute/deaf for user %s: mute=%v, deaf=%v\n", data.UserID, data.Mute, data.Deaf)
		}
	}
	clientsMu.Unlock()

	writer.WriteHeader(http.StatusOK)
}

func GetOutboundIP() net.IP {
	conn, err := net.Dial("udp", "8.8.8.8:80")
	if err != nil {
		log.Fatal(err)
	}
	defer conn.Close()

	localAddr := conn.LocalAddr().(*net.UDPAddr)

	return localAddr.IP
}

func createMediaEngine() (*webrtc.MediaEngine, error) {
	m := &webrtc.MediaEngine{}

	if err := m.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType:    webrtc.MimeTypeOpus,
			ClockRate:   48000,
			Channels:    2,
			SDPFmtpLine: "minptime=10;usedtx=1;useinbandfec=1",
		},
		PayloadType: 109, // matches Firefox; Chrome offers are remapped to 109 by the bootloader shim
	}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, err
	}

	if err := m.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			// VP8 is the only video codec the 2017-era web clients use (SDP.js hardcodes it). The PT here is
			// only a default: Pion answers with the client's own PT and MultiplexTrack rewrites per receiver.
			// No RTX: the client's generated SDP never declares it, so it would never be negotiated.
			MimeType:    webrtc.MimeTypeVP8,
			ClockRate:   90000,
			SDPFmtpLine: "",
			// same feedback the client puts on its own video m-lines (SDP.js makeMedia)
			RTCPFeedback: []webrtc.RTCPFeedback{
				{Type: "ccm", Parameter: "fir"},
				{Type: "nack"},
				{Type: "nack", Parameter: "pli"},
				{Type: "goog-remb"},
			},
		},
		PayloadType: 96,
	}, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, err
	}

	return m, nil
} // https://github.com/spacebarchat/pion-webrtc/blob/main/pion-sfu/main.go#L33

func handleIPDiscovery(conn *net.UDPConn, remoteAddr *net.UDPAddr, ssrc uint32) {
	packet := make([]byte, 70) //allocate 70 byte packet

	binary.BigEndian.PutUint16(packet[0:2], 2)    // response 0x2
	binary.BigEndian.PutUint16(packet[2:4], 70)   // packet length
	binary.BigEndian.PutUint32(packet[4:8], ssrc) // ssrc uint32

	ipStr := remoteAddr.IP.String()
	copy(packet[8:], ipStr) //copy ip string into space at index 8

	binary.BigEndian.PutUint16(packet[68:70], uint16(remoteAddr.Port))

	_, err := conn.WriteToUDP(packet, remoteAddr)
	if err != nil {
		fmt.Printf("Error sending IP discovery response: %v\n", err)
	}
}

func StartUDPHandler(port int) {
	addr, _ := net.ResolveUDPAddr("udp", fmt.Sprintf(":%d", port))
	conn, err := net.ListenUDP("udp", addr)
	if err != nil {
		log.Fatalf("failed to bind UDP socket on %d: %v", port, err)
	}
	
	conn.SetReadBuffer(4 * 1024 * 1024)

	go func() {
		buf := make([]byte, 1500)

		for {
			n, remoteAddr, _ := conn.ReadFromUDP(buf)

			if n == 70 {
				ssrc := binary.BigEndian.Uint32(buf[4:8])
				handleIPDiscovery(conn, remoteAddr, ssrc)

				client := FindClientBySSRC(ssrc)

				if client != nil {
					client.udpAddr = remoteAddr
					client.udpSocket = conn
				}

				fmt.Println("IP Discovery performed")
			} else if n > 12 {
				ssrc := binary.BigEndian.Uint32(buf[8:12])

				if client := FindClientBySSRC(ssrc); client != nil {
					client.HandleUDP(buf[:n], "audio")
				} else if client := FindClientByVideoSSRC(ssrc); client != nil {
					client.HandleUDP(buf[:n], "video")
				} else {
					logUnknownUDPSSRC(ssrc, remoteAddr)
				}
			}
		}
	}()
}

func main() {
	var err error
	err = godotenv.Load()
	if err != nil {
		log.Fatal("Error loading .env file")
	}

	if len(os.Args) < 3 {
		fmt.Println("Usage: rtc-server <rtc-port> <udp-port> [public-ip] [test-mode]")
    	return
	}

	Port, err = strconv.Atoi(os.Args[1])
	if err != nil {
		log.Fatal("Invalid RTC port")
	}

	UDPPort, err = strconv.Atoi(os.Args[2])
	if err != nil {
		log.Fatal("Invalid UDP port")
	}

	PublicIP = false

	if len(os.Args) > 3 {
		IP = string(os.Args[3])
		PublicIP = true
	} else {
		IP = GetOutboundIP().String()
		PublicIP = false
	}

	RTC_SECRET_KEY = os.Getenv("RTC_SECRET_KEY")
	
	TestMode = true //Remove this when done testing as below takes it in

	if len(os.Args) > 4 {
		TestModeTemp, err := strconv.ParseBool(os.Args[4])

		if err != nil {
			log.Fatal("Invalid TestMode toggle")
		}

		TestMode = TestModeTemp
	}

	mediaEngine, err := createMediaEngine()

	settingEngine := webrtc.SettingEngine{}
	settingEngine.SetLite(true)

	// restrict to UDP4 to improve compatibility with Firefox's strict ICE parser
	settingEngine.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})

	if PublicIP {
		settingEngine.SetICEAddressRewriteRules(webrtc.ICEAddressRewriteRule{
			External:        []string{IP},
			AsCandidateType: webrtc.ICECandidateTypeHost,
			Mode:            webrtc.ICEAddressRewriteReplace,
		})
	}
	// this is so that the sdp offer always sends our public IP
	// in case our SFU server is behind NAT

	// debug logging, remove when done
	logFactory := logging.NewDefaultLoggerFactory()
	logFactory.DefaultLogLevel = logging.LogLevelWarn
	settingEngine.LoggerFactory = logFactory

	// all of our traffic will be coming from a single port, and multiplexed
	mux, err := ice.NewMultiUDPMuxFromPort(Port)

	if err != nil {
		log.Fatalf("NewMultiUDPMuxFromPort: %v", err)
	}

	settingEngine.SetICEUDPMux(mux)

	// Create an InterceptorRegistry. This is the user configurable RTP/RTCP Pipeline.
	// This provides NACKs, RTCP Reports and other features. If you use `webrtc.NewPeerConnection`
	// this is enabled by default. If you are manually managing You MUST create a InterceptorRegistry
	// for each PeerConnection.
	interceptorRegistry := &interceptor.Registry{}

	// We want TWCC in case the subscriber supports it
	if err = webrtc.ConfigureTWCCSender(mediaEngine, interceptorRegistry); err != nil {
		panic(err)
	}

	if err = webrtc.ConfigureRTCPReports(interceptorRegistry); err != nil {
		panic(err)
	}

	webrtcAPI = webrtc.NewAPI(
		webrtc.WithMediaEngine(mediaEngine),
		webrtc.WithSettingEngine(settingEngine),
		webrtc.WithInterceptorRegistry(interceptorRegistry),
	)

	http.HandleFunc("/", handleSignaling)
	http.HandleFunc("/internal/sync", handleSync)
	http.HandleFunc("/internal/update", handleInternalUpdate)
	StartUDPHandler(UDPPort)
	go StartSpeakingMonitor()
	fmt.Println("[OLDCORD] RTC Server v2.0 is up on " + IP + ":" + strconv.Itoa(Port))
	log.Fatal(http.ListenAndServe(":"+strconv.Itoa(Port), nil))
}

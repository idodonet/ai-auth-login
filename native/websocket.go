package main

// Default dialer policy follows CLIProxyAPI 8522538's
// codex_websockets_connection.go and xai_websockets_executor.go.
import (
	"context"
	"io"
	"net"
	"net/http"
	"time"

	"github.com/gorilla/websocket"
)

type singleConnection struct {
	net.Conn
	accepted bool
}

func (l *singleConnection) Accept() (net.Conn, error) {
	if l.accepted {
		return nil, net.ErrClosed
	}
	l.accepted = true
	return l.Conn, nil
}
func (l *singleConnection) Close() error   { return nil }
func (l *singleConnection) Addr() net.Addr { return l.Conn.LocalAddr() }

// Only the private stdio connection uses the local upgrade. The actual upstream
// handshake, TLS, compression and frames are all owned by Go/Gorilla, as upstream.
func bridgeWebsocket(c command, input io.Reader) error {
	client, local := net.Pipe()
	defer client.Close()
	defer local.Close()
	server := &http.Server{ReadHeaderTimeout: 30 * time.Second}
	defer server.Close()
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dialer := websocket.Dialer{
			Proxy: http.ProxyFromEnvironment, HandshakeTimeout: 30 * time.Second, EnableCompression: true,
			NetDialContext: (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		}
		headers := header(c.Headers)
		// These are deliberately case-preserved by the original Codex header builder.
		for _, name := range []string{"session_id", "ChatGPT-Account-ID"} {
			if value := headers.Get(name); value != "" {
				headers.Del(name)
				headers[name] = []string{value}
			}
		}
		upstream, res, err := dialer.DialContext(workerContext, c.URL, headers)
		if err != nil {
			if res != nil {
				defer res.Body.Close()
				w.Header().Set("Connection", "close")
				copyRetryHeaders(w.Header(), res.Header)
				http.Error(w, "Responses WebSocket upgrade rejected.", res.StatusCode)
			} else {
				local.Close()
			}
			return
		}
		defer upstream.Close()
		upstream.EnableWriteCompression(false)
		stop := context.AfterFunc(workerContext, func() { upstream.Close(); local.Close() })
		defer stop()
		// The Node ws object stays intact. This upgrade never opens a listening port.
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		downstream, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer downstream.Close()
		downstream.EnableWriteCompression(false)
		forwardControl := func(from, to *websocket.Conn) {
			from.SetPingHandler(func(data string) error {
				if from == upstream {
					// Match CLIProxyAPI's native keepalive handler. JS pause or
					// event-loop latency must not delay the provider's pong.
					if err := from.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(10*time.Second)); err != nil {
						return err
					}
				}
				return to.WriteControl(websocket.PingMessage, []byte(data), time.Now().Add(10*time.Second))
			})
			from.SetPongHandler(func(data string) error {
				return to.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(10*time.Second))
			})
		}
		forwardControl(upstream, downstream)
		forwardControl(downstream, upstream)
		relay := func(to, from *websocket.Conn) error {
			for {
				if from == upstream && c.Provider == "codex" {
					_ = from.SetReadDeadline(time.Now().Add(5 * time.Minute))
				}
				kind, payload, err := from.ReadMessage()
				if err != nil {
					if closed, ok := err.(*websocket.CloseError); ok && closed.Code != websocket.CloseAbnormalClosure && closed.Code != websocket.CloseTLSHandshake {
						_ = to.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(closed.Code, closed.Text), time.Now().Add(10*time.Second))
					}
					return err
				}
				// Match the upstream message APIs: incomplete messages never forward.
				if err = to.WriteMessage(kind, payload); err != nil {
					return err
				}
			}
		}
		finished := make(chan error, 2)
		go func() { finished <- relay(upstream, downstream) }()
		go func() { finished <- relay(downstream, upstream) }()
		<-finished
		// A clean close is already forwarded; closing both connections also releases a
		// blocked writer/read on disconnect, cancellation, or malformed framing.
		upstream.Close()
		downstream.Close()
		<-finished
	})
	go func() { _ = server.Serve(&singleConnection{Conn: local}) }()
	go func() { _, _ = io.Copy(client, input); client.Close() }()
	return emit(metadata{Status: 200}, client)
}

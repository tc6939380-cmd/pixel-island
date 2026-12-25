/*
 * Self-contained Real-Time Public Sync Engine for《像素出格 · 像素小岛》
 * - Zero external dependencies / zero CDN needed (works reliably on Mainland China 4G/5G & Campus Wi-Fi)
 * - Primary Channel: Public WSS MQTT 3.1.1 over WebSocket (wss://broker.emqx.io:8084/mqtt)
 * - Local Same-Browser Fast Path: BroadcastChannel (instant testing across tabs on one computer!)
 * - Optional Custom Local/LAN WebSocket Override: ?ws=ws://<lan-ip>:3000
 */
(function (global) {
  'use strict';

  const DEFAULT_BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
  ];

  // ---- Minimal RFC-compliant MQTT 3.1.1 binary packet encoder / decoder ----
  function encodeUtf8(str) {
    return new TextEncoder().encode(str);
  }
  function decodeUtf8(bytes) {
    return new TextDecoder().decode(bytes);
  }
  function encodeVarLen(len) {
    const out = [];
    do {
      let b = len % 128;
      len = Math.floor(len / 128);
      if (len > 0) b |= 0x80;
      out.push(b);
    } while (len > 0);
    return out;
  }
  function encodeMqttStr(str) {
    const b = encodeUtf8(str);
    const out = new Uint8Array(2 + b.length);
    out[0] = (b.length >> 8) & 0xff;
    out[1] = b.length & 0xff;
    out.set(b, 2);
    return out;
  }
  function concatU8(arrays) {
    let total = 0;
    for (const a of arrays) total += a.length;
    const res = new Uint8Array(total);
    let offset = 0;
    for (const a of arrays) {
      res.set(a, offset);
      offset += a.length;
    }
    return res;
  }
  function makeConnectPacket(clientId, keepAliveSec) {
    const proto = encodeMqttStr('MQTT');
    const flags = new Uint8Array([4, 2, (keepAliveSec >> 8) & 0xff, keepAliveSec & 0xff]);
    const cid = encodeMqttStr(clientId);
    const remLen = proto.length + flags.length + cid.length;
    const header = new Uint8Array([0x10, ...encodeVarLen(remLen)]);
    return concatU8([header, proto, flags, cid]);
  }
  function makeSubscribePacket(pktId, topic) {
    const idBytes = new Uint8Array([(pktId >> 8) & 0xff, pktId & 0xff]);
    const tBytes = encodeMqttStr(topic);
    const qos = new Uint8Array([0]);
    const remLen = idBytes.length + tBytes.length + qos.length;
    const header = new Uint8Array([0x82, ...encodeVarLen(remLen)]);
    return concatU8([header, idBytes, tBytes, qos]);
  }
  function makePublishPacket(topic, payloadStr, retain) {
    const tBytes = encodeMqttStr(topic);
    const pBytes = encodeUtf8(payloadStr);
    const remLen = tBytes.length + pBytes.length;
    const firstByte = 0x30 | (retain ? 0x01 : 0x00);
    const header = new Uint8Array([firstByte, ...encodeVarLen(remLen)]);
    return concatU8([header, tBytes, pBytes]);
  }
  function makePingPacket() {
    return new Uint8Array([0xc0, 0x00]);
  }

  // Stream parser (handles multiple MQTT packets in one WS frame or split across frames)
  class MqttStreamParser {
    constructor(onPacket) {
      this.buf = new Uint8Array(0);
      this.onPacket = onPacket;
    }
    push(chunk) {
      this.buf = concatU8([this.buf, chunk]);
      while (this.buf.length >= 2) {
        let mult = 1;
        let remLen = 0;
        let idx = 1;
        let completeLen = false;
        while (idx < this.buf.length && idx <= 4) {
          const b = this.buf[idx++];
          remLen += (b & 0x7f) * mult;
          if ((b & 0x80) === 0) {
            completeLen = true;
            break;
          }
          mult *= 128;
        }
        if (!completeLen) return;
        const total = idx + remLen;
        if (this.buf.length < total) return;
        const pkt = this.buf.subarray(0, total);
        this.buf = this.buf.subarray(total);
        this._dispatch(pkt, idx);
      }
    }
    _dispatch(pkt, headerLen) {
      const first = pkt[0];
      const type = first >> 4;
      const qos = (first >> 1) & 0x03;
      if (type === 2) {
        this.onPacket({ type: 'CONNACK', code: pkt[headerLen + 1] });
      } else if (type === 9) {
        this.onPacket({ type: 'SUBACK' });
      } else if (type === 13) {
        this.onPacket({ type: 'PINGRESP' });
      } else if (type === 3) {
        const tLen = (pkt[headerLen] << 8) | pkt[headerLen + 1];
        const tStart = headerLen + 2;
        const topic = decodeUtf8(pkt.subarray(tStart, tStart + tLen));
        let pStart = tStart + tLen;
        if (qos > 0) pStart += 2;
        const payload = decodeUtf8(pkt.subarray(pStart));
        this.onPacket({ type: 'PUBLISH', topic, payload });
      }
    }
  }

  class PixelSyncChannel {
    constructor(opts) {
      this.room = (opts.room || 'pxg2026').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'pxg2026';
      this.role = opts.role || 'desktop';
      this.clientId = 'pxg_' + this.role[0] + '_' + Math.random().toString(36).slice(2, 10);
      this.topicPrefix = 'pixels-beyond-grid/v1/' + this.room;
      this.topicEvents = this.topicPrefix + '/events';
      this.topicState = this.topicPrefix + '/state';
      this.onMessage = opts.onMessage || function () {};
      this.onStatus = opts.onStatus || function () {};
      this.customWs = opts.customWs || '';
      this.brokers = opts.brokers || DEFAULT_BROKERS;
      this.brokerIdx = 0;
      this.ws = null;
      this.connected = false;
      this.pingTimer = null;
      this.reconnectTimer = null;
      this.seenIds = new Set();
      this.pktSeq = 1;
      this.closed = false;

      // Instant same-browser tab sync (works even completely offline on one laptop!)
      try {
        this.bc = new BroadcastChannel('pxg_room_' + this.room);
        this.bc.onmessage = (e) => {
          if (e.data) this._handleIncoming(e.data, 'local');
        };
      } catch (_) {
        this.bc = null;
      }

      this._connect();
    }

    _rememberMsg(id) {
      if (!id) return false;
      if (this.seenIds.has(id)) return true;
      this.seenIds.add(id);
      if (this.seenIds.size > 300) {
        const first = this.seenIds.values().next().value;
        this.seenIds.delete(first);
      }
      return false;
    }

    _handleIncoming(msg, via) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.sender === this.clientId) return;
      if (msg.msgId && this._rememberMsg(msg.msgId)) return;
      this.onMessage(msg, via);
    }

    _connect() {
      if (this.closed) return;
      clearTimeout(this.reconnectTimer);
      clearInterval(this.pingTimer);

      // Optional LAN raw WebSocket mode (?ws=ws://192.168.x.x:3000)
      if (this.customWs) {
        this._connectRawWs(this.customWs);
        return;
      }

      const url = this.brokers[this.brokerIdx % this.brokers.length];
      this.onStatus({ state: 'connecting', text: '正在连接公网实时通道...', broker: url });

      let ws;
      try {
        ws = new WebSocket(url, 'mqtt');
        ws.binaryType = 'arraybuffer';
      } catch (err) {
        this._scheduleReconnect();
        return;
      }
      this.ws = ws;
      const parser = new MqttStreamParser((pkt) => {
        if (pkt.type === 'CONNACK') {
          if (pkt.code === 0) {
            this.connected = true;
            this.onStatus({ state: 'online', text: '公网实时通道已连接', broker: url });
            ws.send(makeSubscribePacket(this.pktSeq++, this.topicEvents));
            ws.send(makeSubscribePacket(this.pktSeq++, this.topicState));
            // Announce presence & request latest state if mobile
            this.send({ type: 'hello', role: this.role });
            if (this.role === 'mobile') {
              this.send({ type: 'sync_req' });
            }
          } else {
            ws.close();
          }
        } else if (pkt.type === 'PUBLISH') {
          try {
            const obj = JSON.parse(pkt.payload);
            this._handleIncoming(obj, 'mqtt');
          } catch (_) {}
        }
      });

      const connectTimeout = setTimeout(() => {
        if (!this.connected && this.ws === ws) {
          try { ws.close(); } catch (_) {}
        }
      }, 6500);

      ws.onopen = () => {
        ws.send(makeConnectPacket(this.clientId, 45));
        this.pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(makePingPacket()); } catch (_) {}
          }
        }, 25000);
      };

      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          parser.push(new Uint8Array(ev.data));
        }
      };

      ws.onerror = () => {};

      ws.onclose = () => {
        clearTimeout(connectTimeout);
        clearInterval(this.pingTimer);
        const wasConnected = this.connected;
        this.connected = false;
        if (!this.closed) {
          if (!wasConnected) this.brokerIdx++;
          this.onStatus({ state: 'reconnecting', text: '通道重连中...', broker: url });
          this._scheduleReconnect();
        }
      };
    }

    _connectRawWs(url) {
      this.onStatus({ state: 'connecting', text: '正在连接局域网直连...', broker: url });
      try {
        const ws = new WebSocket(url);
        this.ws = ws;
        ws.onopen = () => {
          this.connected = true;
          this.onStatus({ state: 'online', text: '局域网零延迟已连接', broker: url });
          this.send({ type: 'hello', role: this.role });
          if (this.role === 'mobile') this.send({ type: 'sync_req' });
        };
        ws.onmessage = (ev) => {
          try {
            const obj = JSON.parse(ev.data);
            if (obj.room && obj.room !== this.room) return;
            this._handleIncoming(obj, 'lan');
          } catch (_) {}
        };
        ws.onclose = () => {
          this.connected = false;
          if (!this.closed) {
            this.onStatus({ state: 'reconnecting', text: '局域网重连中...', broker: url });
            this._scheduleReconnect();
          }
        };
      } catch (_) {
        this._scheduleReconnect();
      }
    }

    _scheduleReconnect() {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this._connect(), 2200);
    }

    send(payload, opts) {
      const msg = Object.assign({}, payload, {
        room: this.room,
        sender: this.clientId,
        ts: Date.now(),
        msgId: this.clientId + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      });
      this._rememberMsg(msg.msgId);

      // Local BroadcastChannel (instant same-PC preview)
      if (this.bc) {
        try { this.bc.postMessage(msg); } catch (_) {}
      }

      // Network transport
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
      const jsonStr = JSON.stringify(msg);
      if (this.customWs) {
        try { this.ws.send(jsonStr); return true; } catch (_) { return false; }
      }
      const topic = (opts && opts.state) ? this.topicState : this.topicEvents;
      const retain = Boolean(opts && opts.retain);
      try {
        this.ws.send(makePublishPacket(topic, jsonStr, retain));
        return true;
      } catch (_) {
        return false;
      }
    }

    close() {
      this.closed = true;
      clearTimeout(this.reconnectTimer);
      clearInterval(this.pingTimer);
      if (this.ws) { try { this.ws.close(); } catch (_) {} }
      if (this.bc) { try { this.bc.close(); } catch (_) {} }
    }
  }

  global.PixelSyncChannel = PixelSyncChannel;
})(window);

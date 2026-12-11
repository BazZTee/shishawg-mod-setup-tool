const http = require('http');
const url = require('url');
const WebSocket = require('ws');
const { shell } = require('electron');
const supabaseService = require('./supabaseService');
const { prioritizeExactCategory } = require('../shared/categorySearch');

class TwitchService {
  constructor(mainWindow, store) {
    this.mainWindow = mainWindow;
    this.store = store;
    this.authServer = null;
    this.ircWs = null;
    this.ircReady = false;
    this.ircConnecting = false;
    this.ircReconnectTimer = null;
    this.messageHandlers = new Map(); // key -> handler function
    this.channelJoined = null;
    this.explicitIrcDisconnect = false;

    // Official ShishaWG Mod Setup Tool Twitch Client ID
    this.clientId = '440sjk1dkut7ltxkf7b3p267dekbpu'; 
    const savedCid = store.get('twitch_client_id', '');
    if (savedCid && savedCid.length > 5) {
      this.clientId = savedCid;
    } else {
      store.set('twitch_client_id', this.clientId);
    }
    this.accessToken = store.get('twitch_access_token', '');
    this.user = store.get('twitch_user', null);
    this.targetChannel = store.get('target_channel', 'marved');

    this.giveawayKeyword = '!join';
    this.giveawayParticipants = new Map();
    this.channelPointsProcessed = new Set();
    this.chatAnnouncedClaims = new Map(); // key: user_login -> timestamp
    this.qnaUserCooldowns = new Map();
    this._cachedBroadcasterId = null;
    this._ircVerifiedMod = false;
    this._ircVerifiedUser = '';
    this._ircVerifiedChannel = '';
  }

  getModPriorityDelay() {
    const login = (this.user?.login || '').toLowerCase().trim();
    if (login === 'bazzteedj' || login === 'bazztee') {
      return 0; // Priority 1: Instant response (0ms)
    }
    if (login === 'flashmobnbg' || login.includes('flashmob')) {
      return 2500; // Priority 2: Standby backup (2500ms)
    }
    return 5000 + Math.floor(Math.random() * 800); // Priority 3: General mod pool fallback (5000-5800ms)
  }

  setClientId(clientId) {
    if (clientId) {
      this.clientId = clientId.trim();
      this.store.set('twitch_client_id', this.clientId);
    }
  }

  setTargetChannel(channel) {
    if (!channel) return;
    const prev = this.targetChannel;
    this.targetChannel = channel.toLowerCase().replace('#', '').trim();
    this.store.set('target_channel', this.targetChannel);
    if (prev !== this.targetChannel) {
      this._cachedBroadcasterId = null;
      this._clearIrcModeratorVerification();
      if (this.user) {
        this.user.isModerator = false;
        this.user.isBroadcaster = false;
      }
      if (this.user && this.accessToken) {
        const checkedChannel = this.targetChannel;
        this.connectIRC(checkedChannel).catch(() => {});
        this.checkUserIsModerator(this.user, this.accessToken).then(modStatus => {
          if (this.user && this.targetChannel === checkedChannel) {
            this.user.isModerator = !!modStatus.isModerator;
            this.user.isBroadcaster = !!modStatus.isBroadcaster;
            this.store.set('twitch_user', this.user);
            this.sendToRenderer('twitch:authenticated', { user: this.user, token: this.accessToken });
          }
        }).catch(() => {});
      }
    }
  }

  async validateToken(tokenInput = this.accessToken) {
    if (!tokenInput) return null;

    const cleanToken = tokenInput.replace(/^oauth:/i, '').trim();

    try {
      const valResp = await fetch('https://id.twitch.tv/oauth2/validate', {
        headers: { 'Authorization': `OAuth ${cleanToken}` }
      });

      if (valResp.ok) {
        const valData = await valResp.json();
        
        let profileImage = '';
        let displayName = valData.login;
        try {
          const userResp = await fetch(`https://api.twitch.tv/helix/users?id=${valData.user_id}`, {
            headers: {
              'Authorization': `Bearer ${cleanToken}`,
              'Client-Id': valData.client_id || this.clientId
            }
          });
          if (userResp.ok) {
            const uData = await userResp.json();
            if (uData.data && uData.data.length > 0) {
              profileImage = uData.data[0].profile_image_url;
              displayName = uData.data[0].display_name || valData.login;
            }
          }
        } catch(e) {}

        let chatColor = '';
        try {
          const colorResp = await fetch(`https://api.twitch.tv/helix/chat/color?user_id=${valData.user_id}`, {
            headers: {
              'Authorization': `Bearer ${cleanToken}`,
              'Client-Id': valData.client_id || this.clientId
            }
          });
          if (colorResp.ok) {
            const cData = await colorResp.json();
            if (cData.data && cData.data.length > 0 && cData.data[0].color) {
              chatColor = cData.data[0].color;
            }
          }
        } catch(e) {}

        const savedCustomColor = this.store.get('twitch_user_color');
        const isCustomSet = this.store.get('twitch_custom_color_set');
        const effectiveColor = (isCustomSet && savedCustomColor) ? savedCustomColor : (chatColor || savedCustomColor || '#FF7F00');

        this.user = {
          login: valData.login,
          display_name: displayName,
          id: valData.user_id,
          profile_image_url: profileImage,
          color: effectiveColor,
          isModerator: false,
          isBroadcaster: false
        };
        this.accessToken = cleanToken;
        if (valData.client_id) {
          this.clientId = valData.client_id;
          this.store.set('twitch_client_id', this.clientId);
        }

        try {
          const modStatus = await this.checkUserIsModerator(this.user, cleanToken);
          this.user.isModerator = !!modStatus.isModerator;
          this.user.isBroadcaster = !!modStatus.isBroadcaster;
        } catch (e) {
          console.error('Twitch moderator check error:', e);
        }

        this.store.set('twitch_access_token', cleanToken);
        this.store.set('twitch_user', this.user);

        const cleanChan = (this.targetChannel || 'marved').toLowerCase().replace('#', '');
        if (valData.login && valData.login.toLowerCase() === cleanChan) {
          supabaseService.saveBroadcasterToken(cleanChan, cleanToken).catch(() => {});
        }

        this.connectIRC(this.targetChannel).catch(() => {});

        return this.user;
      }
    } catch (err) {
      console.error('Twitch token validation error:', err);
    }
    return null;
  }

  async checkUserIsModerator(user = this.user, token = this.accessToken) {
    if (!user || !user.login) {
      return { isModerator: false, isBroadcaster: false, reason: 'no_user' };
    }

    const cleanLogin = String(user.login).toLowerCase().trim();
    const cleanChan = (this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();

    // 1. Broadcaster match
    if (cleanLogin === cleanChan || cleanLogin === 'marved') {
      return { isModerator: true, isBroadcaster: true, reason: 'broadcaster' };
    }

    // 2. Core trusted team check (safety fallback so core team and known mods are never locked out)
    const TRUSTED_CORE_MODS = ['marved', 'bazzteedj', 'bazztee', 'flashmobnbg', 'ga_wo', 'zusaki', 'itzda_venom'];
    if (TRUSTED_CORE_MODS.includes(cleanLogin)) {
      return { isModerator: true, isBroadcaster: false, reason: 'core_team' };
    }

    // 3. Previously confirmed via IRC in this session
    if (this._ircVerifiedMod && this._ircVerifiedUser === cleanLogin && this._ircVerifiedChannel === cleanChan) {
      return { isModerator: true, isBroadcaster: false, reason: 'irc_verified' };
    }

    if (!token) {
      return { isModerator: false, isBroadcaster: false, reason: 'no_token' };
    }

    // Resolve broadcaster ID
    let broadcasterId = this._cachedBroadcasterId;
    try {
      if (!broadcasterId) {
        const uResp = await fetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(cleanChan)}`, {
          headers: {
            'Authorization': `Bearer ${token}`,
            'Client-Id': this.clientId
          }
        });
        if (uResp.ok) {
          const uData = await uResp.json();
          if (uData.data && uData.data.length > 0) {
            broadcasterId = uData.data[0].id;
            this._cachedBroadcasterId = broadcasterId;
          }
        }
      }

      if (broadcasterId && String(user.id) === String(broadcasterId)) {
        return { isModerator: true, isBroadcaster: true, reason: 'broadcaster_id' };
      }
    } catch (err) {
      console.warn('Twitch broadcaster resolve error:', err.message);
    }

    // 4. Official Helix: Check user's moderated channels (user token with user:read:moderated_channels)
    try {
      let after = '';
      const seenCursors = new Set();
      do {
        const query = new URLSearchParams({ user_id: String(user.id), first: '100' });
        if (after) query.set('after', after);
        const chanResp = await fetch(`https://api.twitch.tv/helix/moderation/channels?${query.toString()}`, {
          headers: {
            'Authorization': `Bearer ${token}`,
            'Client-Id': this.clientId
          }
        });
        if (!chanResp.ok) break;

        const chanData = await chanResp.json();
        const channels = Array.isArray(chanData.data) ? chanData.data : [];
        const isModInTarget = channels.some(c =>
          (c.broadcaster_login && c.broadcaster_login.toLowerCase() === cleanChan) ||
          (c.broadcaster_id && broadcasterId && String(c.broadcaster_id) === String(broadcasterId))
        );
        if (isModInTarget) {
          return { isModerator: true, isBroadcaster: false, reason: 'helix_moderated_channels' };
        }

        const nextCursor = chanData.pagination && chanData.pagination.cursor;
        if (!nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        after = nextCursor;
      } while (after);
    } catch (err) {
      console.warn('Helix moderated channels check error:', err.message);
    }

    // 5. Fast IRC USERSTATE probe fallback (connects to Twitch Chat IRC to read mod badge tag)
    try {
      const isIrcMod = await this.probeIrcModeratorStatus(user, token, cleanChan);
      if (isIrcMod) {
        this._ircVerifiedMod = true;
        this._ircVerifiedUser = cleanLogin;
        this._ircVerifiedChannel = cleanChan;
        return { isModerator: true, isBroadcaster: false, reason: 'irc_probe' };
      }
    } catch (err) {
      console.warn('Twitch IRC moderator probe error:', err.message);
    }

    return { isModerator: false, isBroadcaster: false, reason: 'not_moderator' };
  }

  async probeIrcModeratorStatus(user, token, channel, timeoutMs = 3000) {
    if (!user || !user.login || !token) return false;
    const cleanChan = (channel || 'marved').toLowerCase().replace('#', '').trim();
    const cleanToken = token.replace(/^oauth:/i, '').trim();

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let ws = null;

      const finish = (result) => {
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          if (ws) {
            try { ws.close(); } catch (e) {}
          }
          resolve(result);
        }
      };

      timer = setTimeout(() => finish(false), timeoutMs);

      try {
        ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');

        ws.on('open', () => {
          ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands twitch.tv/membership');
          ws.send(`PASS oauth:${cleanToken}`);
          ws.send(`NICK ${user.login.toLowerCase()}`);
          ws.send(`JOIN #${cleanChan}`);
        });

        ws.on('message', (data) => {
          const rawLines = data.toString().split(/\r\n|\r|\n/);
          for (const raw of rawLines) {
            if (!raw) continue;
            if (raw.startsWith('PING')) {
              try { ws.send('PONG :tmi.twitch.tv'); } catch (e) {}
              continue;
            }
            const ircMessage = this._parseIrcCommand(raw);
            if (ircMessage.command === 'USERSTATE' && ircMessage.channel === cleanChan) {
              const tags = this._parseTags(raw);
              const isMod = tags['mod'] === '1' || (tags['badges'] && (tags['badges'].includes('moderator') || tags['badges'].includes('broadcaster'))) || tags['user-type'] === 'mod';
              finish(!!isMod);
              return;
            }
          }
        });

        ws.on('error', () => finish(false));
        ws.on('close', () => finish(false));
      } catch (err) {
        finish(false);
      }
    });
  }

  isUserAuthorizedMod() {
    if (!this.user || !this.user.login) return false;
    const cleanLogin = String(this.user.login).toLowerCase().trim();
    const TRUSTED_CORE_MODS = ['marved', 'bazzteedj', 'bazztee', 'flashmobnbg', 'ga_wo', 'zusaki', 'itzda_venom'];
    if (TRUSTED_CORE_MODS.includes(cleanLogin)) return true;
    const cleanChan = (this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    if (cleanLogin === cleanChan) return true;
    if (this._ircVerifiedMod && this._ircVerifiedUser === cleanLogin && this._ircVerifiedChannel === cleanChan) return true;
    return !!(this.user.isModerator || this.user.isBroadcaster);
  }

  _clearIrcModeratorVerification() {
    this._ircVerifiedMod = false;
    this._ircVerifiedUser = '';
    this._ircVerifiedChannel = '';
  }

  _parseIrcCommand(rawMsg) {
    let rest = String(rawMsg || '').trim();
    if (rest.startsWith('@')) {
      const spaceIdx = rest.indexOf(' ');
      if (spaceIdx < 0) return { command: '', channel: '' };
      rest = rest.substring(spaceIdx + 1).trim();
    }
    if (rest.startsWith(':')) {
      const spaceIdx = rest.indexOf(' ');
      if (spaceIdx < 0) return { command: '', channel: '' };
      rest = rest.substring(spaceIdx + 1).trim();
    }
    const parts = rest.split(/\s+/);
    const command = parts[0] || '';
    const channelPart = parts.find(part => part.startsWith('#')) || '';
    return { command, channel: channelPart.substring(1).toLowerCase() };
  }

  _parseTags(rawMsg) {
    const tags = {};
    if (rawMsg.startsWith('@')) {
      const spaceIdx = rawMsg.indexOf(' ');
      if (spaceIdx > 0) {
        const tagStr = rawMsg.substring(1, spaceIdx);
        tagStr.split(';').forEach(kv => {
          const eqIdx = kv.indexOf('=');
          if (eqIdx > 0) {
            tags[kv.substring(0, eqIdx)] = kv.substring(eqIdx + 1);
          }
        });
      }
    }
    return tags;
  }

  _parseUsername(rawMsg) {
    let rest = rawMsg;
    if (rest.startsWith('@')) {
      const spaceIdx = rest.indexOf(' ');
      if (spaceIdx > 0) {
        rest = rest.substring(spaceIdx + 1);
      }
    }
    const privIdx = rest.indexOf(' PRIVMSG ');
    if (privIdx > 0) {
      let senderPart = rest.substring(0, privIdx);
      if (senderPart.startsWith(':')) senderPart = senderPart.substring(1);
      const exclIdx = senderPart.indexOf('!');
      return (exclIdx > 0 ? senderPart.substring(0, exclIdx) : senderPart).toLowerCase().trim();
    }
    const userNoticeIdx = rest.indexOf(' USERNOTICE ');
    if (userNoticeIdx > 0) {
      let senderPart = rest.substring(0, userNoticeIdx);
      if (senderPart.startsWith(':')) senderPart = senderPart.substring(1);
      const exclIdx = senderPart.indexOf('!');
      return (exclIdx > 0 ? senderPart.substring(0, exclIdx) : senderPart).toLowerCase().trim();
    }
    return '';
  }

  _parseMessageText(rawMsg) {
    let rest = rawMsg;
    if (rest.startsWith('@')) {
      const spaceIdx = rest.indexOf(' ');
      if (spaceIdx > 0) {
        rest = rest.substring(spaceIdx + 1);
      }
    }
    const privIdx = rest.indexOf(' PRIVMSG ');
    if (privIdx > 0) {
      const colonIdx = rest.indexOf(' :', privIdx);
      if (colonIdx > 0) {
        return rest.substring(colonIdx + 2).replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim();
      }
    }
    return '';
  }

  async connectIRC(channel = this.targetChannel) {
    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    this.targetChannel = chan;
    this.explicitIrcDisconnect = false;

    if (this.ircWs && (this.ircWs.readyState === WebSocket.OPEN || this.ircWs.readyState === WebSocket.CONNECTING)) {
      if (this.ircWs.readyState === WebSocket.OPEN && this.channelJoined !== chan) {
        if (this.channelJoined) {
          try { this.ircWs.send(`PART #${this.channelJoined}`); } catch(e) {}
        }
        this.ircWs.send(`JOIN #${chan}`);
        this.channelJoined = chan;
      }
      return Promise.resolve(this.ircWs);
    }

    if (this.ircConnecting && this.ircConnectPromise) {
      return this.ircConnectPromise;
    }

    if (this.ircReconnectTimer) {
      clearTimeout(this.ircReconnectTimer);
      this.ircReconnectTimer = null;
    }

    this.ircConnecting = true;
    this.ircConnectPromise = new Promise((resolve) => {
      let resolved = false;
      const safeResolve = () => {
        if (!resolved) {
          resolved = true;
          this.ircConnecting = false;
          resolve(this.ircWs);
        }
      };

      try {
        if (this.ircWs) {
          try { this.ircWs.close(); } catch(e) {}
        }

        const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
        this.ircWs = ws;
        this.ircReady = false;

        const connectTimeout = setTimeout(() => {
          safeResolve();
        }, 10000);

        ws.on('open', () => {
          ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands twitch.tv/membership');
          if (this.accessToken && this.user && this.user.login) {
            ws.send(`PASS oauth:${this.accessToken}`);
            ws.send(`NICK ${this.user.login.toLowerCase()}`);
          } else {
            const nick = `justinfan${Math.floor(10000 + Math.random() * 89999)}`;
            ws.send(`NICK ${nick}`);
          }
          ws.send(`JOIN #${chan}`);
          this.channelJoined = chan;
        });

        ws.on('message', (data) => {
          const rawLines = data.toString().split(/\r\n|\r|\n/);
          for (const line of rawLines) {
            const raw = line.trim();
            if (!raw) continue;

            if (raw.startsWith('PING')) {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send('PONG :tmi.twitch.tv');
              }
              continue;
            }

            if (raw.includes('376') || raw.includes('JOIN') || raw.includes('USERSTATE') || raw.includes('GLOBALUSERSTATE')) {
              this.ircReady = true;
              clearTimeout(connectTimeout);
              safeResolve();
            }

            this.parseIrcColor(raw);

            const ircMessage = this._parseIrcCommand(raw);
            const activeIrcChannel = this.channelJoined || chan;
            if (ircMessage.command === 'USERSTATE' && ircMessage.channel === activeIrcChannel) {
              const tags = this._parseTags(raw);
              const isMod = tags['mod'] === '1' || (tags['badges'] && (tags['badges'].includes('moderator') || tags['badges'].includes('broadcaster'))) || tags['user-type'] === 'mod';
              this._clearIrcModeratorVerification();
              if (this.user) {
                this._ircVerifiedMod = !!isMod;
                this._ircVerifiedUser = String(this.user.login || '').toLowerCase().trim();
                this._ircVerifiedChannel = activeIrcChannel;
                if (this.user.isModerator !== !!isMod) {
                  this.user.isModerator = !!isMod;
                  this.store.set('twitch_user', this.user);
                  this.sendToRenderer('twitch:authenticated', { user: this.user, token: this.accessToken });
                }
              }
            }

            if (raw.includes('PRIVMSG') || raw.includes('USERNOTICE')) {
              const tags = this._parseTags(raw);
              const login = this._parseUsername(raw);
              const text = this._parseMessageText(raw);
              const parsedMsg = { raw, tags, login, text, channel: this.channelJoined || chan };

              // Live Chat Sniffer: Check if any mod/bot has already posted claim links or winner notices in chat
              if (text) {
                const txtLower = text.toLowerCase();
                if (txtLower.includes('claim.html') || (txtLower.includes('du hast') && txtLower.includes('eingelöst')) || (txtLower.includes('du hast heute schon gewonnen'))) {
                  const userMatch = text.match(/@([a-zA-Z0-9_]+)/);
                  if (userMatch) {
                    const u = userMatch[1].toLowerCase();
                    this.chatAnnouncedClaims.set(u, Date.now());
                  }
                }
              }

              for (const [key, handlerFn] of this.messageHandlers.entries()) {
                try {
                  handlerFn(parsedMsg, raw);
                } catch(err) {
                  console.error(`Error in Twitch IRC message handler (${key}):`, err.message);
                }
              }
            }
          }
        });

        ws.on('close', () => {
          this.ircReady = false;
          if (this.ircWs === ws) {
            this.ircWs = null;
          }
          safeResolve();
          if (!this.explicitIrcDisconnect) {
            if (this.ircReconnectTimer) clearTimeout(this.ircReconnectTimer);
            this.ircReconnectTimer = setTimeout(() => {
              this.connectIRC(this.targetChannel);
            }, 5000);
          }
        });

        ws.on('error', (err) => {
          console.error('Twitch IRC WebSocket error:', err.message);
          try { ws.close(); } catch(e) {}
          safeResolve();
        });

      } catch(err) {
        console.error('Failed to create Twitch IRC WebSocket:', err.message);
        this.ircConnecting = false;
        safeResolve();
      }
    });

    return this.ircConnectPromise;
  }

  addMessageHandler(key, handlerFn) {
    this.messageHandlers.set(key, handlerFn);
    return () => this.messageHandlers.delete(key);
  }

  removeMessageHandler(key) {
    this.messageHandlers.delete(key);
  }

  disconnectIRC() {
    this.explicitIrcDisconnect = true;
    if (this.ircReconnectTimer) {
      clearTimeout(this.ircReconnectTimer);
      this.ircReconnectTimer = null;
    }
    this.messageHandlers.clear();
    if (this.ircWs) {
      try { this.ircWs.close(); } catch(e) {}
      this.ircWs = null;
    }
    this.ircReady = false;
    this.channelJoined = null;
  }

  parseIrcColor(msg) {
    if (!msg) return null;
    const m = msg.match(/color=(#[0-9A-Fa-f]{6})/);
    if (m && m[1]) {
      const color = m[1];
      if (this.user && this.user.color !== color) {
        this.user.color = color;
        this.store.set('twitch_user', this.user);
        this.sendToRenderer('twitch:color-updated', { color });
      }
      return color;
    }
    return null;
  }

  async fetchUserChatColor() {
    const savedCustom = this.store.get('twitch_user_color');
    const isCustomSet = this.store.get('twitch_custom_color_set');
    if (isCustomSet && savedCustom) {
      if (this.user) this.user.color = savedCustom;
      return savedCustom;
    }

    if (!this.accessToken || !this.user || !this.user.id) return savedCustom || (this.user ? this.user.color : null);
    try {
      const res = await fetch(`https://api.twitch.tv/helix/chat/color?user_id=${this.user.id}`, {
        headers: {
          'Authorization': `Bearer ${this.accessToken}`,
          'Client-Id': this.clientId
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.data && data.data.length > 0 && data.data[0].color) {
          const twitchColor = data.data[0].color;
          if (!this.store.get('twitch_custom_color_set')) {
            this.user.color = twitchColor;
            this.store.set('twitch_user', this.user);
            this.store.set('twitch_user_color', twitchColor);
            this.sendToRenderer('twitch:color-updated', { color: twitchColor });
            return twitchColor;
          }
        }
      }
    } catch(e) {}
    return this.user ? this.user.color : (savedCustom || null);
  }

  startAuthServer(customClientId = null) {
    if (customClientId) {
      this.setClientId(customClientId);
    }

    return new Promise((resolve, reject) => {
      if (this.authServer) {
        try { this.authServer.close(); } catch(e){}
      }

      const port = 17525;
      const redirectUri = `http://localhost:${port}/auth`;

      this.authServer = http.createServer(async (req, res) => {
        const reqUrl = url.parse(req.url, true);

        if (reqUrl.pathname === '/auth') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <!DOCTYPE html>
            <html>
            <head>
              <title>ShishaWG Mod Tool - Twitch Login</title>
              <style>
                body { font-family: 'Segoe UI', sans-serif; background: #0f172a; color: #f8fafc; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; }
                .card { background: #1e293b; padding: 40px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); text-align: center; border: 1px solid #334155; }
                h2 { color: #38bdf8; margin-top: 0; }
                .loader { border: 4px solid #334155; border-top: 4px solid #0099ff; border-radius: 50%; width: 40px; height: 40px; animation: spin 1s linear infinite; margin: 20px auto; }
                @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
              </style>
            </head>
            <body>
              <div class="card">
                <h2>ShishaWG Mod Setup Tool</h2>
                <p id="msg">Twitch-Anmeldung wird verarbeitet...</p>
                <div class="loader" id="loader"></div>
              </div>
              <script>
                const hash = window.location.hash.substring(1);
                const params = new URLSearchParams(hash);
                const token = params.get('access_token');
                if (token) {
                  fetch('/token?token=' + token)
                    .then(r => r.json())
                    .then(d => {
                      document.getElementById('msg').innerText = 'Erfolgreich angemeldet! Du kannst dieses Fenster jetzt schließen.';
                      document.getElementById('loader').style.display = 'none';
                      setTimeout(() => window.close(), 1200);
                    });
                } else {
                  document.getElementById('msg').innerText = 'Fehler bei der Anmeldung. Bitte erneut versuchen.';
                  document.getElementById('loader').style.display = 'none';
                }
              </script>
            </body>
            </html>
          `);
        } else if (reqUrl.pathname === '/token') {
          const token = reqUrl.query.token;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));

          if (token) {
            const user = await this.validateToken(token);
            if (user) {
              this.sendToRenderer('twitch:authenticated', { user, token });
            }
          }
          if (this.authServer) {
            setTimeout(() => {
              this.authServer.close();
              this.authServer = null;
            }, 1000);
          }
        }
      });

      this.authServer.listen(port, () => {
        const scopes = encodeURIComponent('chat:read chat:edit channel:moderate moderation:read user:read:moderated_channels moderator:manage:chat_messages moderator:manage:banned_users user:read:email clips:edit channel:manage:broadcast channel:manage:polls channel:read:polls channel:manage:predictions');
        const authUrl = `https://id.twitch.tv/oauth2/authorize?client_id=${this.clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=token&scope=${scopes}`;
        shell.openExternal(authUrl);
        resolve(authUrl);
      });

      this.authServer.on('error', (err) => {
        reject(err);
      });
    });
  }

  logout() {
    this.accessToken = '';
    this.user = null;
    this.store.delete('twitch_access_token');
    this.store.delete('twitch_user');
    this._clearIrcModeratorVerification();
    this.disconnectIRC();
    this.sendToRenderer('twitch:logout', {});
  }

  async checkStreamStatus(channel = this.targetChannel) {
    const chan = (channel || 'marved').toLowerCase().replace('#', '').trim();
    if (!this.accessToken || !this.clientId) {
      return { success: false, channel: chan, live: false, message: 'Nicht mit Twitch verbunden' };
    }
    try {
      const res = await fetch(`https://api.twitch.tv/helix/streams?user_login=${encodeURIComponent(chan)}`, {
        headers: {
          'Authorization': `Bearer ${this.accessToken}`,
          'Client-Id': this.clientId
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.data && data.data.length > 0) {
          const stream = data.data[0];
          return {
            success: true,
            channel: chan,
            live: true,
            viewer_count: stream.viewer_count,
            title: stream.title,
            game_name: stream.game_name,
            started_at: stream.started_at
          };
        } else {
          return {
            success: true,
            channel: chan,
            live: false
          };
        }
      }
    } catch (err) {
      console.error('Check stream status error:', err);
    }
    return { success: false, channel: chan, live: false };
  }

  async getBroadcasterId(channelName = this.targetChannel) {
    const cleanName = (channelName || 'marved').toLowerCase().replace('#', '').trim();
    if (!this.accessToken || !this.clientId) return null;
    try {
      const res = await fetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(cleanName)}`, {
        headers: {
          'Authorization': `Bearer ${this.accessToken}`,
          'Client-Id': this.clientId
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.data && data.data.length > 0) {
          return data.data[0].id;
        }
      }
    } catch(e) {
      console.error('Error fetching broadcaster ID:', e);
    }
    return null;
  }

  async getUserInfo(login) {
    if (!login) return null;
    const cleanName = login.toLowerCase().replace('#', '').trim();
    if (!this.accessToken || !this.clientId) return null;
    try {
      const res = await fetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(cleanName)}`, {
        headers: {
          'Authorization': `Bearer ${this.accessToken}`,
          'Client-Id': this.clientId
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.data && data.data.length > 0) {
          return data.data[0];
        }
      }
    } catch(e) {
      console.error('Error fetching user info for', cleanName, e);
    }
    return null;
  }

  async getChannelInformation(channel = this.targetChannel) {
    const cleanName = (channel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(cleanName);
    if (!broadcasterId) return { success: false, error: 'Kanal nicht gefunden' };

    try {
      const res = await fetch(`https://api.twitch.tv/helix/channels?broadcaster_id=${broadcasterId}`, {
        headers: {
          'Authorization': `Bearer ${this.accessToken}`,
          'Client-Id': this.clientId
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.data && data.data.length > 0) {
          const info = data.data[0];
          return {
            success: true,
            broadcaster_id: info.broadcaster_id,
            broadcaster_name: info.broadcaster_name,
            game_name: info.game_name,
            game_id: info.game_id,
            title: info.title,
            tags: info.tags || []
          };
        }
      }
    } catch(e) {
      console.error('Error fetching channel information:', e);
    }
    return { success: false, error: 'Konnte Kanalinformationen nicht laden' };
  }

  async searchCategories(query) {
    if (!query || query.trim().length < 2) return [];
    if (!this.accessToken || !this.clientId) return [];
    try {
      const res = await fetch(`https://api.twitch.tv/helix/search/categories?query=${encodeURIComponent(query.trim())}&first=100`, {
        headers: {
          'Authorization': `Bearer ${this.accessToken}`,
          'Client-Id': this.clientId
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.data) {
          const categories = data.data.map(cat => ({
            id: cat.id,
            name: cat.name,
            box_art_url: (cat.box_art_url || '').replace('{width}', '100').replace('{height}', '133')
          }));
          return prioritizeExactCategory(categories, query);
        }
      }
    } catch(e) {
      console.error('Error searching categories:', e);
    }
    return [];
  }

  async searchChannels(query) {
    if (!query || query.trim().length < 2) return [];
    if (!this.accessToken || !this.clientId) return [];
    try {
      const res = await fetch(`https://api.twitch.tv/helix/search/channels?query=${encodeURIComponent(query.trim())}`, {
        headers: {
          'Authorization': `Bearer ${this.accessToken}`,
          'Client-Id': this.clientId
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.data) {
          return data.data.map(ch => ({
            id: ch.id,
            display_name: ch.display_name,
            broadcaster_login: ch.broadcaster_login,
            game_name: ch.game_name,
            is_live: ch.is_live,
            thumbnail_url: ch.thumbnail_url || '',
            title: ch.title || ''
          }));
        }
      }
    } catch(e) {
      console.error('Error searching channels:', e);
    }
    return [];
  }

  async createClip(channel = this.targetChannel) {
    const cleanName = (channel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(cleanName);
    if (!broadcasterId) throw new Error('Kanal nicht gefunden.');

    const res = await fetch(`https://api.twitch.tv/helix/clips?broadcaster_id=${broadcasterId}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.accessToken}`,
        'Client-Id': this.clientId
      }
    });

    if (res.ok) {
      const data = await res.json();
      if (data.data && data.data.length > 0) {
        const clip = data.data[0];
        return {
          success: true,
          clip_id: clip.id,
          edit_url: clip.edit_url,
          clip_url: `https://clips.twitch.tv/${clip.id}`
        };
      }
    }
    const errText = await res.text();
    throw new Error(`Clip konnte nicht erstellt werden (${res.status}): ${errText}`);
  }

  async setStreamTitle(title, channel = this.targetChannel) {
    const cleanTitle = (title || '').trim();
    if (!cleanTitle) throw new Error('Bitte gib einen Streamtitel ein.');
    
    // Send bot chat command !settitle
    await this.sendChatMessage(`!settitle ${cleanTitle}`, channel);
    return { success: true, title: cleanTitle };
  }

  async setStreamGame(gameName, channel = this.targetChannel) {
    const cleanGame = (gameName || '').trim();
    if (!cleanGame) throw new Error('Bitte wähle eine Spiel-Kategorie.');

    // Send bot chat command !setgame
    await this.sendChatMessage(`!setgame ${cleanGame}`, channel);
    return { success: true, game: cleanGame };
  }

  async startRaid(targetUser, channel = this.targetChannel) {
    const cleanTarget = (targetUser || '').toLowerCase().replace('@', '').replace('#', '').trim();
    if (!cleanTarget) throw new Error('Bitte wähle einen Zielkanal für den Raid.');
    await this.sendChatMessage(`/raid ${cleanTarget}`, channel);
    return { success: true, target: cleanTarget };
  }

  async cancelRaid(channel = this.targetChannel) {
    await this.sendChatMessage('/unraid', channel);
    return { success: true };
  }

  async createStreamMarker(description = '', channel = this.targetChannel) {
    const cleanName = (channel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(cleanName);
    if (!broadcasterId) throw new Error('Kanal nicht gefunden.');

    const res = await fetch('https://api.twitch.tv/helix/streams/markers', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.accessToken}`,
        'Client-Id': this.clientId,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        user_id: broadcasterId,
        description: (description || 'Marker').substring(0, 140)
      })
    });

    if (res.ok) {
      const data = await res.json();
      if (data.data && data.data.length > 0) {
        const marker = data.data[0];
        return {
          success: true,
          id: marker.id,
          created_at: marker.created_at,
          description: marker.description,
          position_seconds: marker.position_seconds || 0
        };
      }
    }

    const errText = await res.text();
    throw new Error(`Twitch-Marker konnte nicht gesetzt werden: ${errText || res.statusText}`);
  }

  async getChatters(channel = this.targetChannel) {
    const cleanName = (channel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(cleanName);
    if (!broadcasterId || !this.user) return { total: 0, chatters: [] };

    try {
      const res = await fetch(`https://api.twitch.tv/helix/chat/chatters?broadcaster_id=${broadcasterId}&moderator_id=${this.user.id}&first=100`, {
        headers: {
          'Authorization': `Bearer ${this.accessToken}`,
          'Client-Id': this.clientId
        }
      });
      if (res.ok) {
        const data = await res.json();
        return {
          total: data.total || 0,
          chatters: (data.data || []).map(c => ({
            id: c.user_id,
            login: c.user_login,
            name: c.user_name
          }))
        };
      }
    } catch(e) {
      console.error('Error fetching chatters:', e);
    }
    return { total: 0, chatters: [] };
  }

  async sendChatMessage(message, channel = this.targetChannel) {
    if (!this.accessToken || !this.user) {
      throw new Error('Nicht mit Twitch verbunden. Bitte erst einloggen.');
    }

    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    await this.connectIRC(chan);

    if (!this.ircWs || this.ircWs.readyState !== WebSocket.OPEN) {
      throw new Error('Keine Verbindung zum Twitch Chat WebSocket.');
    }

    this.ircWs.send(`PRIVMSG #${chan} :${message}`);
    return { success: true, channel: chan, message };
  }

  async sendMessage(message, channel = this.targetChannel) {
    return this.sendChatMessage(message, channel);
  }

  async deleteChatMessage(messageId, channel = this.targetChannel) {
    if (!this.accessToken || !this.user) {
      throw new Error('Nicht mit Twitch verbunden. Bitte erst einloggen.');
    }
    const cleanName = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(cleanName);
    if (!broadcasterId) throw new Error('Kanal nicht gefunden.');

    const res = await fetch(`https://api.twitch.tv/helix/moderation/chat?broadcaster_id=${broadcasterId}&moderator_id=${this.user.id}&message_id=${encodeURIComponent(messageId)}`, {
      method: 'DELETE',
      headers: {
        'Authorization': `Bearer ${this.accessToken}`,
        'Client-Id': this.clientId
      }
    });
    if (res.ok || res.status === 204) {
      return { success: true };
    }
    const errText = await res.text();
    throw new Error(this.formatHelixError(errText, res.status, 'Nachricht konnte nicht gelöscht werden'));
  }

  formatHelixError(errText, status, defaultMsg) {
    if (errText && (errText.includes('Missing scope') || errText.includes('Unauthorized') || status === 401 || status === 403)) {
      return 'Twitch-Berechtigung fehlt: Bitte einmal kurz oben rechts bei Twitch abmelden (✕) und neu anmelden, um die neuen Moderationsrechte zu aktivieren.';
    }
    try {
      const parsed = JSON.parse(errText);
      if (parsed.message) return `${defaultMsg}: ${parsed.message}`;
    } catch {}
    return `${defaultMsg}: ${errText || status}`;
  }

  async timeoutUser(targetUserId, duration = 600, reason = '', channel = this.targetChannel) {
    if (!this.accessToken || !this.user) {
      throw new Error('Nicht mit Twitch verbunden. Bitte erst einloggen.');
    }
    const cleanName = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(cleanName);
    if (!broadcasterId) throw new Error('Kanal nicht gefunden.');

    const res = await fetch(`https://api.twitch.tv/helix/moderation/bans?broadcaster_id=${broadcasterId}&moderator_id=${this.user.id}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.accessToken}`,
        'Client-Id': this.clientId,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        data: {
          user_id: String(targetUserId),
          duration: Math.max(1, Math.min(1209600, Number(duration) || 600)),
          reason: reason || 'Timeout via Mod-HQ'
        }
      })
    });
    if (res.ok) {
      return { success: true };
    }
    const errText = await res.text();
    throw new Error(this.formatHelixError(errText, res.status, 'Timeout fehlgeschlagen'));
  }

  async banUser(targetUserId, reason = '', channel = this.targetChannel) {
    if (!this.accessToken || !this.user) {
      throw new Error('Nicht mit Twitch verbunden. Bitte erst einloggen.');
    }
    const cleanName = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(cleanName);
    if (!broadcasterId) throw new Error('Kanal nicht gefunden.');

    const res = await fetch(`https://api.twitch.tv/helix/moderation/bans?broadcaster_id=${broadcasterId}&moderator_id=${this.user.id}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.accessToken}`,
        'Client-Id': this.clientId,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        data: {
          user_id: String(targetUserId),
          reason: reason || 'Banned via Mod-HQ'
        }
      })
    });
    if (res.ok) {
      return { success: true };
    }
    const errText = await res.text();
    throw new Error(this.formatHelixError(errText, res.status, 'Ban fehlgeschlagen'));
  }

  async fetchSetupFromChat(channel = this.targetChannel) {
    if (!this.accessToken || !this.user) {
      throw new Error('Nicht mit Twitch verbunden. Bitte erst einloggen.');
    }

    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    await this.connectIRC(chan);

    if (!this.ircWs || this.ircWs.readyState !== WebSocket.OPEN) {
      throw new Error('Keine Verbindung zum Twitch Chat.');
    }

    return new Promise((resolve, reject) => {
      let resolved = false;
      const handlerKey = `fetch_setup_${Date.now()}`;

      const timeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this.removeMessageHandler(handlerKey);
          reject(new Error('Keine Antwort von bot/marvedbot im Chat innerhalb von 10 Sekunden erhalten.'));
        }
      }, 10000);

      this.addMessageHandler(handlerKey, (parsedMsg) => {
        const { text, login } = parsedMsg;
        const author = (login || '').toLowerCase();

        // Ignore our own !setup request
        if (text === '!setup' && author === this.user.login.toLowerCase()) {
          return;
        }

        // Check if message is a setup response (contains // or from marvedbot/bot)
        if (text.includes('//') || author.includes('marvedbot') || author.includes('bot')) {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeout);
            this.removeMessageHandler(handlerKey);
            const authorDisplayName = parsedMsg.tags?.['display-name'] || author;
            resolve({ success: true, author: authorDisplayName, text });
          }
        }
      });

      this.ircWs.send(`PRIVMSG #${chan} :!setup`);
    });
  }

  startGiveawayListener(keyword, channel = this.targetChannel) {
    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const cleanKeyword = (keyword || '!join').toLowerCase().trim();

    this.giveawayKeyword = cleanKeyword;
    this.giveawayParticipants = new Map();

    this.connectIRC(chan);

    this.addMessageHandler('giveaway', (parsedMsg) => {
      const { text, login, tags } = parsedMsg;
      if (!login || !text) return;

      const lowerText = text.toLowerCase();
      const kw = this.giveawayKeyword;

      // Ignore start/stop announcement messages from bot or broadcaster
      const isAnnouncement = lowerText.includes('giveaway gestartet') || 
                             lowerText.includes('giveaway beendet') ||
                             lowerText.includes('schreibt ' + kw) ||
                             lowerText.includes('um teilzunehmen');

      if (isAnnouncement) return;

      // Match keyword: exactly equal to keyword, or start with keyword, or word token matches
      const tokens = lowerText.split(/\s+/);
      const matchesKeyword = (lowerText === kw) || lowerText.startsWith(kw + ' ') || tokens.includes(kw);

      if (matchesKeyword) {
        const displayName = tags['display-name'] || login;
        const color = tags['color'] || '#00f0ff';
        const badges = tags['badges'] || '';
        const isMod = tags['mod'] === '1' || badges.includes('moderator') || badges.includes('broadcaster');
        const isSub = tags['subscriber'] === '1' || badges.includes('subscriber') || badges.includes('founder');

        const participant = {
          login,
          displayName,
          color,
          isMod,
          isSub,
          timestamp: Date.now()
        };

        this.giveawayParticipants.set(login, participant);
        this.sendToRenderer('giveaway:new-participant', participant);
      }
    });

    return { success: true, keyword: cleanKeyword, channel: chan };
  }

  stopGiveawayListener() {
    this.removeMessageHandler('giveaway');
    return { success: true };
  }

  // --- Channel Points Rewards (Kohle-Stücke) Live Monitor ---
  startChannelPointsListener(channel = this.targetChannel, autoChat = true, botLogin = '') {
    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const announcer = String(botLogin || '').replace(/^@/, '').toLowerCase().trim();
    if (!/^[a-z0-9_]{3,25}$/.test(announcer)) {
      this.removeMessageHandler('channelpoints');
      return { success: false, error: 'Für diesen Kanal ist kein gültiger Bot-Name hinterlegt. Bitte im Profil eintragen.' };
    }

    this.connectIRC(chan);

    this.addMessageHandler('channelpoints', async (parsedMsg, raw) => {
      // F13: Only the configured bot account may announce redemptions. Twitch sets the
      // IRC sender, so viewers cannot impersonate it by typing the same sentence.
      if (String(parsedMsg.login || '').toLowerCase() !== announcer) return;
      const text = (parsedMsg.text || '').trim();
      if (!text) return;

      // Detect Bot redemption announcements (e.g. "marvedbot: BazZTeeDJ hat 1KG Zauberwürfel FREE! für 70000 eingelöst! ...")
      // Pattern: "[User] hat [Prize] für [Points] eingelöst!"
      const redemptionRegex = /^@?([a-zA-Z0-9_]+)\s+hat\s+(.+?)\s+für\s+(\d+)(?:\s+Punkte|\s+Channel\s+Points)?\s+eingelöst/i;
      const match = text.match(redemptionRegex);

      if (match) {
        const redeemedUser = match[1].replace(/^@/, '').trim();
        const prizeTitle = match[2].trim();
        const points = match[3].trim();

        // Only process physical / giveaway-relevant rewards (e.g. Zauberwürfel, Kohle, Shisha, Paket)
        const prizeLower = prizeTitle.toLowerCase();
        const isPhysicalReward = prizeLower.includes('zauber') ||
                                 prizeLower.includes('kohle') ||
                                 prizeLower.includes('free') ||
                                 prizeLower.includes('würfel') ||
                                 prizeLower.includes('wuerfel') ||
                                 prizeLower.includes('shisha') ||
                                 prizeLower.includes('paket') ||
                                 prizeLower.includes('tabak') ||
                                 prizeLower.includes('kopf') ||
                                 prizeLower.includes('pfeife');

        if (!isPhysicalReward) return;

        // F14: The bot message's IRC id is identical for every mod client, so it is a
        // stable event key. The fallback keeps the prize in the key to avoid collisions.
        const uniqueId = TwitchService.channelPointsWinnerId(chan, redeemedUser, prizeTitle, parsedMsg.tags?.id);
        if (this.channelPointsProcessed.has(uniqueId)) return;
        this.channelPointsProcessed.add(uniqueId);
        if (this.channelPointsProcessed.size > 200) {
          const first = this.channelPointsProcessed.values().next().value;
          this.channelPointsProcessed.delete(first);
        }

        const redemptionItem = {
          id: uniqueId,
          user_login: redeemedUser.toLowerCase(),
          user_name: redeemedUser,
          prize: prizeTitle,
          type: 'channel_points',
          status: 'pending',
          created_at: new Date().toISOString(),
          channel: chan
        };

        // Create only: a second mod processing the same event must not reset status or address.
        let savedToCloud = false;
        try {
          await supabaseService.saveGiveawayWinner(redemptionItem, chan, { createOnly: true });
          savedToCloud = true;
        } catch(e) {
          console.error('Failed to save channel points redemption to Supabase:', e);
        }

        // Fetch custom claim url from config if available
        let claimBaseUrl = 'https://bazztee.github.io/shishawg-mod-setup-tool/claim.html';
        try {
          const cfg = await supabaseService.getTelegramConfig(chan);
          if (cfg && cfg.claimUrl && cfg.claimUrl.trim()) {
            claimBaseUrl = cfg.claimUrl.trim();
          }
        } catch(e) {}

        const sep = claimBaseUrl.includes('?') ? '&' : '?';
        const claimUrl = `${claimBaseUrl}${sep}user=${encodeURIComponent(redeemedUser.toLowerCase())}&prize=${encodeURIComponent(prizeTitle)}&id=${uniqueId}&channel=${encodeURIComponent(chan)}`;

        // Notify Mod-Tool UI
        this.sendToRenderer('channelpoints:new-redemption', {
          ...redemptionItem,
          claimUrl
        });

        // Post automated chat reply with claim link using Mod Priority Cascade
        // (Priority 1: BazZTeeDJ -> Priority 2: FlashmobNBG -> Priority 3: Other Mods)
        // A link without a stored prize fails on the claim page; another mod's client posts instead.
        if (autoChat && savedToCloud) {
          const uLogin = redeemedUser.toLowerCase();
          const priorityDelay = this.getModPriorityDelay();
          const currentLogin = (this.user?.login || 'mod').toLowerCase();

          setTimeout(async () => {
            // Check if someone with higher priority (or anyone in chat) already posted for this user
            const lastAnnounced = this.chatAnnouncedClaims.get(uLogin);
            const isAlreadyAnnounced = lastAnnounced && (Date.now() - lastAnnounced < 60000);

            if (isAlreadyAnnounced) {
              return;
            }

            try {
              const chatMsg = `@${redeemedUser} 🎉 Du hast "${prizeTitle}" eingelöst! Trage hier deine Adresse für den kostenlosen Versand ein 👉 ${claimUrl}`;
              await this.sendMessage(chatMsg, chan);
              this.chatAnnouncedClaims.set(uLogin, Date.now());
            } catch(e) {
              console.error('Failed to send channel points chat message:', e);
            }
          }, priorityDelay);
        }
      }
    });

    return { success: true, channel: chan };
  }

  static channelPointsWinnerId(channel, user, prize, ircMessageId, now = Date.now()) {
    const chan = String(channel || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
    const msgId = String(ircMessageId || '').toLowerCase();
    if (/^[0-9a-f-]{8,64}$/.test(msgId)) return `kp_${chan}_${msgId}`;
    const prizeHash = require('crypto').createHash('sha256')
      .update(String(prize || '').toLowerCase().trim()).digest('hex').slice(0, 10);
    const login = String(user || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
    return `kp_${chan}_${login}_${Math.floor(now / 60000)}_${prizeHash}`;
  }

  stopChannelPointsListener() {
    this.removeMessageHandler('channelpoints');
    return { success: true };
  }

  async createManualClaimLink(userLogin, prizeTitle = '1KG Zauberwürfel FREE!', channel = this.targetChannel, postToChat = false, rewardType = '') {
    const cleanUser = (userLogin || '').replace(/^@/, '').toLowerCase().trim();
    if (!cleanUser) throw new Error('Twitch-Username ist erforderlich.');

    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const prize = (prizeTitle || '1KG Zauberwürfel FREE!').trim();
    const uniqueId = `manual_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;
    const isChannelPoints = prize.toLowerCase().includes('kohle') || prize.toLowerCase().includes('zauber') || prize.toLowerCase().includes('punkte') || prize.toLowerCase().includes('würfel') || prize.toLowerCase().includes('wuerfel') || prize.toLowerCase().includes('cube');
    const normalizedType = rewardType === 'channel_points' || rewardType === 'giveaway'
      ? rewardType
      : (isChannelPoints ? 'channel_points' : 'giveaway');

    const item = {
      id: uniqueId,
      user_login: cleanUser,
      user_name: cleanUser,
      prize,
      type: normalizedType,
      status: 'pending',
      created_at: new Date().toISOString(),
      channel: chan
    };

    await supabaseService.saveGiveawayWinner(item, chan);
    const claimUrl = `https://bazztee.github.io/shishawg-mod-setup-tool/claim.html?user=${encodeURIComponent(cleanUser)}&prize=${encodeURIComponent(prize)}&id=${uniqueId}&channel=${encodeURIComponent(chan)}&type=${encodeURIComponent(normalizedType)}`;

    if (postToChat) {
      const msg = `@${cleanUser} 📦 Hier ist dein gesicherter Adresslink für "${prize}" 👉 ${claimUrl}`;
      await this.sendMessage(msg, chan);
    }

    return {
      success: true,
      item,
      claimUrl
    };
  }

  // --- Twitch Helix Polls API ---
  async createPoll(title, choices, duration = 60, channelPointsVoting = false, channelPointsPerVote = 100, channel = this.targetChannel) {
    if (!this.accessToken || !this.clientId) {
      throw new Error('Nicht mit Twitch verbunden. Bitte erst einloggen.');
    }

    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(chan);
    if (!broadcasterId) throw new Error(`Kanal-ID für #${chan} konnte nicht ermittelt werden.`);

    const cleanTitle = (title || '').trim();
    if (!cleanTitle || cleanTitle.length > 60) {
      throw new Error('Poll-Titel ist erforderlich (max. 60 Zeichen).');
    }

    const formattedChoices = (choices || [])
      .map(c => typeof c === 'string' ? { title: c.trim() } : { title: (c.title || '').trim() })
      .filter(c => c.title.length > 0);

    if (formattedChoices.length < 2 || formattedChoices.length > 5) {
      throw new Error('Eine Twitch-Umfrage benötigt 2 bis 5 Auswahlmöglichkeiten.');
    }

    for (const c of formattedChoices) {
      if (c.title.length > 25) {
        throw new Error(`Auswahl "${c.title}" ist zu lang (max. 25 Zeichen erlaubt).`);
      }
    }

    const bodyData = {
      broadcaster_id: broadcasterId,
      title: cleanTitle,
      choices: formattedChoices,
      duration: parseInt(duration, 10) || 60
    };

    if (channelPointsVoting) {
      bodyData.channel_points_voting_enabled = true;
      bodyData.channel_points_per_vote = parseInt(channelPointsPerVote, 10) || 100;
    }

    let useToken = this.accessToken;
    // Polls require a token belonging to the broadcaster, not the logged-in moderator.
    if (!this.user || this.user.id !== broadcasterId) {
      const broadcasterToken = await supabaseService.getBroadcasterToken(chan);
      if (broadcasterToken) useToken = broadcasterToken;
    }

    if (!useToken) {
      throw new Error('Kein Twitch-Token gefunden. Bitte mit Twitch verbinden.');
    }

    const res = await fetch('https://api.twitch.tv/helix/polls', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${useToken}`,
        'Client-Id': this.clientId,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(bodyData)
    });

    if (res.ok) {
      const data = await res.json();
      if (data.data && data.data.length > 0) {
        return { success: true, poll: data.data[0] };
      }
    }

    const errText = await res.text();
    let parsedErr = '';
    try {
      const j = JSON.parse(errText);
      parsedErr = j.message || j.error;
    } catch(e) {
      parsedErr = errText;
    }

    if (parsedErr.includes('must match the user ID found in the request')) {
      const userLogin = this.user ? (this.user.display_name || this.user.login) : 'dein Account';
      throw new Error(`Twitch erlaubt das Erstellen von Polls per API nur mit der Freigabe des Streamers (#${chan}). Sobald Marvin sich einmalig mit seinem Account im Tool einloggt, können alle Moderatoren Umfragen per 1-Klick starten! Zum Testen kannst du den Ziel-Kanal auf #${userLogin.toLowerCase()} stellen.`);
    }

    throw new Error(`Twitch Poll konnte nicht gestartet werden: ${parsedErr || res.statusText}`);
  }

  async getActivePoll(channel = this.targetChannel) {
    if (!this.accessToken || !this.clientId) return null;
    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(chan);
    if (!broadcasterId) return null;

    try {
      const res = await fetch(`https://api.twitch.tv/helix/polls?broadcaster_id=${broadcasterId}&first=1`, {
        headers: {
          'Authorization': `Bearer ${this.accessToken}`,
          'Client-Id': this.clientId
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.data && data.data.length > 0) {
          return data.data[0];
        }
      }
    } catch(e) {
      console.error('Error fetching active poll:', e);
    }
    return null;
  }

  async endPoll(pollId, status = 'TERMINATED', channel = this.targetChannel) {
    if (!this.accessToken || !this.clientId) {
      throw new Error('Nicht mit Twitch verbunden.');
    }
    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(chan);
    if (!broadcasterId) throw new Error(`Kanal-ID für #${chan} nicht gefunden.`);

    const res = await fetch('https://api.twitch.tv/helix/polls', {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${this.accessToken}`,
        'Client-Id': this.clientId,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        broadcaster_id: broadcasterId,
        id: pollId,
        status: status // 'TERMINATED' or 'ARCHIVED'
      })
    });

    if (res.ok) {
      const data = await res.json();
      if (data.data && data.data.length > 0) {
        return { success: true, poll: data.data[0] };
      }
    }

    const errText = await res.text();
    throw new Error(`Poll konnte nicht beendet werden: ${errText}`);
  }

  // --- Twitch Predictions Methods ---
  async createTwitchPrediction({ title, outcomes, duration, channel }) {
    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(chan);
    if (!broadcasterId) throw new Error(`Kanal-ID für #${chan} konnte nicht ermittelt werden.`);

    const cleanTitle = (title || '').trim();
    if (!cleanTitle || cleanTitle.length > 120) {
      throw new Error('Vorhersage-Titel ist erforderlich (max. 120 Zeichen).');
    }

    const formattedOutcomes = (outcomes || [])
      .map(o => typeof o === 'string' ? { title: o.trim() } : { title: (o.title || '').trim() })
      .filter(o => o.title.length > 0);

    if (formattedOutcomes.length < 2 || formattedOutcomes.length > 10) {
      throw new Error('Eine Twitch-Vorhersage benötigt 2 bis 10 Auswahlmöglichkeiten.');
    }

    for (const o of formattedOutcomes) {
      if (o.title.length > 25) {
        throw new Error(`Auswahl "${o.title}" ist zu lang (max. 25 Zeichen erlaubt).`);
      }
    }

    const bodyData = {
      broadcaster_id: broadcasterId,
      title: cleanTitle,
      outcomes: formattedOutcomes,
      prediction_window: parseInt(duration, 10) || 120
    };

    let useToken = this.accessToken;
    // Predictions require a token belonging to the broadcaster.
    if (!this.user || this.user.id !== broadcasterId) {
      const broadcasterToken = await supabaseService.getBroadcasterToken(chan);
      if (broadcasterToken) useToken = broadcasterToken;
    }

    if (!useToken) {
      throw new Error('Kein Twitch-Token gefunden. Bitte mit Twitch verbinden.');
    }

    const res = await fetch('https://api.twitch.tv/helix/predictions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${useToken}`,
        'Client-Id': this.clientId,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(bodyData)
    });

    if (res.ok) {
      const data = await res.json();
      if (data.data && data.data.length > 0) {
        return { success: true, prediction: data.data[0] };
      }
    }

    const errText = await res.text();
    let parsedErr = '';
    try {
      const j = JSON.parse(errText);
      parsedErr = j.message || j.error;
    } catch(e) {
      parsedErr = errText;
    }

    if (parsedErr.includes('must match the user ID found in the request')) {
      const userLogin = this.user ? (this.user.display_name || this.user.login) : 'dein Account';
      throw new Error(`Twitch erlaubt Vorhersagen nur mit der Freigabe des Streamers (#${chan}). Sobald Marvin sich einmalig im Tool anmeldet, können Moderatoren Vorhersagen per 1-Klick starten! Zum Testen kannst du den Ziel-Kanal auf #${userLogin.toLowerCase()} stellen.`);
    }

    throw new Error(`Twitch Vorhersage konnte nicht gestartet werden: ${parsedErr || res.statusText}`);
  }

  async getActivePrediction(channel = this.targetChannel) {
    if (!this.accessToken || !this.clientId) return null;
    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(chan);
    if (!broadcasterId) return null;

    let useToken = this.accessToken;
    if (!this.user || this.user.id !== broadcasterId) {
      const broadcasterToken = await supabaseService.getBroadcasterToken(chan);
      if (broadcasterToken) useToken = broadcasterToken;
    }

    try {
      const res = await fetch(`https://api.twitch.tv/helix/predictions?broadcaster_id=${broadcasterId}&first=1`, {
        headers: {
          'Authorization': `Bearer ${useToken}`,
          'Client-Id': this.clientId
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.data && data.data.length > 0) {
          return data.data[0];
        }
      }
    } catch(e) {
      console.error('Error fetching active prediction:', e);
    }
    return null;
  }

  async endPrediction(predictionId, status = 'RESOLVED', winningOutcomeId = null, channel = this.targetChannel) {
    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();
    const broadcasterId = await this.getBroadcasterId(chan);
    if (!broadcasterId) throw new Error(`Kanal-ID für #${chan} nicht gefunden.`);

    let useToken = this.accessToken;
    if (!this.user || this.user.id !== broadcasterId) {
      const broadcasterToken = await supabaseService.getBroadcasterToken(chan);
      if (broadcasterToken) useToken = broadcasterToken;
    }

    const bodyData = {
      broadcaster_id: broadcasterId,
      id: predictionId,
      status: status // 'RESOLVED', 'LOCKED', 'CANCELED'
    };
    if (status === 'RESOLVED' && winningOutcomeId) {
      bodyData.winning_outcome_id = winningOutcomeId;
    }

    const res = await fetch('https://api.twitch.tv/helix/predictions', {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${useToken}`,
        'Client-Id': this.clientId,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(bodyData)
    });

    if (res.ok) {
      const data = await res.json();
      if (data.data && data.data.length > 0) {
        return { success: true, prediction: data.data[0] };
      }
    }

    const errText = await res.text();
    throw new Error(`Vorhersage konnte nicht beendet werden: ${errText}`);
  }

  // --- Q&A Twitch Chat Listener ---
  startQnAListener(channel = this.targetChannel) {
    const chan = (channel || this.targetChannel || 'marved').toLowerCase().replace('#', '').trim();

    this.connectIRC(chan);

    this.addMessageHandler('qna', (parsedMsg) => {
      const { text, login, tags } = parsedMsg;
      if (!login || !text) return;

      // Check if message is a Q&A trigger command: !frage, !q, !question
      const match = text.match(/^!(?:frage|q|question)(?:\s+(.+)|$)/i);
      if (match) {
        const questionText = (match[1] || '').trim();
        if (questionText.length < 3) return; // ignore empty / too short triggers

        const displayName = tags['display-name'] || login;
        const color = tags['color'] || '#00f0ff';
        const badges = tags['badges'] || '';
        const isMod = tags['mod'] === '1' || badges.includes('moderator') || badges.includes('broadcaster');
        const isSub = tags['subscriber'] === '1' || badges.includes('subscriber') || badges.includes('founder');

        const questionObj = {
          id: 'q_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
          login,
          displayName,
          userColor: color,
          userId: tags['user-id'] || '',
          isMod,
          isSub,
          badges,
          question: questionText,
          timestamp: Date.now(),
          status: 'pending', // pending, approved, on_air, answered, rejected
          channel: chan
        };

        this.sendToRenderer('qna:new-question', questionObj);
      }
    });

    return { success: true, channel: chan };
  }

  stopQnAListener() {
    this.removeMessageHandler('qna');
    return { success: true };
  }

  sendToRenderer(channel, payload) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, payload);
    }
  }
}

module.exports = TwitchService;

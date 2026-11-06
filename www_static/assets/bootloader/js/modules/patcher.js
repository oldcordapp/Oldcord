import { utils } from './utils.js';

function getEnabledPatches() {
  const cookie = document.cookie.split('; ').find((row) => row.startsWith('enabled_patches='));
  if (!cookie) return [];
  try {
    return JSON.parse(decodeURIComponent(cookie.split('=')[1]));
  } catch {
    return [];
  }
}

const patcher = {
  css(css) {
    css = css
      .replaceAll(/d3dsisomax34re.cloudfront.net/g, location.host)
      .replaceAll(/url\(\/assets\//g, `url(${window.assets_cdn_url}/assets/`);

    // User select patch for 2015 if enabled
    if (getEnabledPatches().includes('userSelect') && window.release_date.endsWith('_2015')) {
      css = css.replaceAll(
        /-webkit-user-select:none;-moz-user-select:none;-ms-user-select:none;user-select:none;/g,
        '',
      );
      css = css.replaceAll(/-webkit-user-select:none;/g, '');
      css = css.replaceAll(/user-select:none;/g, '');
      css = css.replaceAll(/-moz-user-select:none;/g, '');
      css = css.replaceAll(/-ms-user-select:none;/g, '');
    }

    css += '\n/* Oldcord Patched */';
    return css;
  },

  js(script, kind, config) {
    script = script.replaceAll(`^a=ice|opus|VP8`, `^a=ice|a=extmap|a=fingerprint|opus|VP8`); //2017-2018 fix
    script = script.replaceAll(`^a=ice|opus|VP9`, `^a=ice|a=extmap|a=fingerprint|opus|VP9`); //2017-2018 fix
    script = script.replaceAll(`"sdparta_"+`, ``); //firefox webrtc doesnt like non numeric values as mid
    script = script.replaceAll(`sdparta_`, ``);

    // Fix client misidentification
    script = script.replace('__[STANDALONE]__', '');

    //script = script.replace(/[A-Za-z_$][\w$]*\[(["'])default\1\]\.createSessionDescription\(e,this\.payloadType,this\.remoteSDP,t,n(?:,this\.bitrate)?\)/g, `new RTCSessionDescription({type:e,sdp:this.remoteSDP})`);
    script = script.replace(`E["default"].createSessionDescription(e,this.payloadType,this.remoteSDP,t,n)`, `new RTCSessionDescription({type:e,sdp:this.remoteSDP})`); //fix for dec 2015
    script = script.replace(`c["default"].createSessionDescription(e,this.payloadType,this.remoteSDP,t,n,this.bitrate)`, `new RTCSessionDescription({type:e,sdp:this.remoteSDP})`); //fix 2016 sdp handling - theres no munging, no plan-b, so simple in 2015-2016, its beautiful
    script = script.replace(`.src=URL.createObjectURL`, `.srcObject=`) //fix webrtc audio playback deprecation on 2015-2016
    script = script.replace(`d(e,t,n,o,r)`, `n`) //fix sdp munging on 2015, other than that the existing code is unified-plan compliant. its beautiful. why the fuck did you mess up 2017 :sob:

    //jan 23 2017 needs these deprecation fixes for webrtc:
    //WebRTC: RTCIceServer.url is deprecated! Use urls instead. b8031ac2-091b-4669-9ff5-182d545ab162:65
    //WebRTC: onaddstream is deprecated! Use peerConnection.ontrack instead.

    //E["default"].createSessionDescription(e,this.payloadType,this.remoteSDP,t,n)
    // Recaptcha support
    if (config.captcha_options.enabled)
      script = script.replaceAll(
        '6Lef5iQTAAAAAKeIvIY-DeexoO3gj7ryl9rLMEnn',
        config.captcha_options.site_key,
      );

    // Disable telemetry
    script = script.replace(/track:function\([^)]*\){/, '$&return;');
    script = script.replace(
      /(function \w+\(e\)){[^p]*post\({.*url:\w\.Endpoints\.TRACK[^}]*}\)}/,
      '$1{}',
    );
    script = script.replace(
      /(?:return\s+)?\w+(?:\.default|\["default"\])\.post\(\{[\s\S]*?url:\w+\.Endpoints\.TRACK[\s\S]*?\}\)(?:\.catch\(function\(\w\)\{[\s\S]*?\}\))?/g,
      'null;',
    );
    script = script.replace(
      /t\.analyticsTrackingStoreMaker=function\(e\){/,
      't.analyticsTrackingStoreMaker=function(e){return;',
    );

    //script = script.replaceAll(
      //`"Firefox"===o.default.name`,
      //`true`
   // ); //force unified plan

    script = script.replaceAll(
      /new\s+RTCPeerConnection\s*\(({\s*iceServers\s*:\s*\w+\s*})\s*,\s*{\s*optional\s*:\s*\[\s*{\s*DtlsSrtpKeyAgreement\s*:\s*(?:!0|true)\s*}\s*]\s*}\)/g,
      'new RTCPeerConnection($1)',
    ); //2015 - first 2017 build fix (webrtc)

    script = script.replaceAll(
      `{mandatory:{OfferToReceiveAudio:!0,OfferToReceiveVideo:!1},optional:[{VoiceActivityDetection:!0}]};`,
      `{OfferToReceiveAudio:!0,OfferToReceiveVideo:!1};`,
    ); //2015 - first 2017 build fix (webrtc)

    script = script.replace('null!=window.chrome', 'null!=window.fuckChromelol');

    script = script.replace('!_.default.supports(p.Features.DESKTOP_CAPTURE)', 'false');
    script = script.replace('window.chrome.app.isInstalled', 'true');

    script = script.replace(
      /case (\w+\.Features\.VIDEO):((?:case \w+\.Features\.\w+:)*return"Chrome"===\w+\.default\.name)/,
      'case $1:return!0;$2',
    );

    if (!utils.isOldplungerEnabled()) {

      script = script.replaceAll(`n.play(),t(n)`, `n.muted=!0,n.onloadedmetadata=function(){n.play(),t(n)}`)
      
      if (getEnabledPatches().includes('forceWebRtcP2P')) {
        script = script.replaceAll(/.p2p=./g, `.p2p=true`);
      }

      script = script.replaceAll(
        `.src=URL.createObjectURL(this._stream)`,
        `.srcObject=this._stream`,
      ); //  deprecation for webrtc fix

      if (/Firefox/.test(navigator.userAgent)) {
        script = script.replaceAll(
          `URL.revokeObjectURL(this._audioElement.src))`,
          `this._audioElement.srcObject = null)`,
        ); //firefox is very finnicky about these
      }

      // Allow emojis anywhere if patch enabled
      if (getEnabledPatches().includes('emojiAnywhere')) {
        script = script.replace(/isEmojiDisabled:function\([^)]*\){/, '$&return false;');
        script = script.replaceAll(/=t.invalidEmojis/g, '=[]');
      }

      // Electron patches if enabled
      if (window.DiscordNative) {
        // Polyfilling Desktop Native API on <April 2018  (Not entirely complete!)
        if (
          window.release_date.endsWith('_2015') ||
          window.release_date.endsWith('_2016') ||
          window.release_date.endsWith('_2017') ||
          (window.release_date.endsWith('_2018') &&
            (window.release_date.startsWith('january') ||
              window.release_date.startsWith('february') ||
              window.release_date.startsWith('march')))
        ) {
          script = script.replace(
            /\/\^win\/\.test\(this\.platform\)/,
            '/^win/.test(window.DiscordNative.process.platform)',
          );
          script = script.replace(
            /"darwin"===this.platform/,
            `"darwin"===window.DiscordNative.process.platform`,
          );
          script = script.replace(
            /"linux"===this.platform/,
            `"linux"===window.DiscordNative.process.platform`,
          );
          script = script.replaceAll(
            /(\w)=\w\?\w.remote.require\(".\/Utils"\):null/g,
            `$1=window.DiscordNative?window.DiscordNative.nativeModules.requireModule("discord_utils"):null`,
          );
          script = script.replaceAll(/return (\w)\?(\w).remote\[(\w)\]:(\w)\[(\w)\]/g, ''); // Stubbing
          script = script.replaceAll(
            /this\.require\(".\/VoiceEngine",!0\)/g,
            `window.DiscordNative.nativeModules.requireModule("discord_voice")`,
          );
          script = script.replace(
            /(\w)\.isMaximized\(\)\?\w\.unmaximize\(\):\w\.maximize\(\)/,
            `$1.maximize()`,
          );
          script = script.replace(
            /window.__require\?"Discord Client"/,
            `window.DiscordNative?"Discord Client"`,
          );
          script = script.replaceAll(
            /\w\.remote\.getCurrentWindow\(\)/g,
            `window.DiscordNative.window`,
          );
          script = script.replaceAll(
            /\w\.remote\.require\((\w)\)/g,
            'window.DiscordNative.nativeModules.requireModule($1)',
          );
        }

        // Polyfill botches for specific builds
        if (
          window.release_date.endsWith('_2016') ||
          (window.release_date.startsWith('january') && window.release_date.endsWith('_2017'))
        ) {
          script = script.replace(
            /\w\.setObservedGamesCallback/,
            `window.DiscordNative.nativeModules.requireModule("discord_utils").setObservedGamesCallback`,
          );
          script = script.replaceAll(
            /var (\w+)=\w\["default"\]\.requireElectron\("powerMonitor",!0\);/g,
            `var $1=window.DiscordNative.powerMonitor;`,
          );
          script = script.replace(
            /var \w=\w\["default"\]\._getCurrentWindow\(\)\.webContents;\w\.removeAllListeners\("devtools-opened"\),\w\.on\("devtools-opened",function\(\){return\(0,\w\.consoleWarning\)\(\w\["default"\]\.Messages\)}\)/,
            '',
          );
        }
        if (
          (window.release_date.endsWith('_2017') && !window.release_date.startsWith('january')) ||
          (window.release_date.endsWith('_2018') &&
            (window.release_date.startsWith('january') ||
              window.release_date.startsWith('february') ||
              window.release_date.startsWith('march')))
        ) {
          script = script.replaceAll(
            /this\.getDiscordUtils\(\)/g,
            `window.DiscordNative.nativeModules.requireModule("discord_utils")`,
          );
          script = script.replaceAll(
            /\w\.default\.requireElectron\("powerMonitor",!0\)/g,
            `window.DiscordNative.powerMonitor`,
          );
          script = script.replaceAll(
            /this\.requireElectron\("powerMonitor",!0\)/g,
            `window.DiscordNative.powerMonitor`,
          );
          script = script.replace(
            /var \w=\w\.default\._getCurrentWindow\(\)\.webContents;\w\.removeAllListeners\("devtools-opened"\),\w\.on\("devtools-opened",function\(\){return\(0,\w\.consoleWarning\)\(\w\.default\.Messages\)}\)/,
            '',
          );
        }

        // Desktop Native API fix for 2018+ (Not entirely complete!)
        if (window.release_date.endsWith('_2018')) {
          script = script.replace(/(\w)\.globals\.releaseChannel/, '$1.app.getReleaseChannel()');
          script = script.replace(/(\w)\.globals\.features/, '$1.features');
          script = script.replace(/(\w)\.globals\[(\w)\]/, '$1[$2]');
          script = script.replace(
            /return \w\.removeAllListeners\("devtools-opened"\),\w\.on\("devtools-opened",function\(\){\w\.emit\("devtools-opened"\)}\),\w/,
            '',
          );
          script = script.replace(
            /var \w=\w\.default\.window\.webContents;\w\.removeAllListeners\("devtools-opened"\),\w\.on\("devtools-opened",function\(\){return\(0,\w\.consoleWarning\)\(\w\.default\.Messages\)}\)/,
            '',
          );
          script = script.replace(
            /return \w\.default\.ensureModule\("discord_spellcheck"\)\.then\(function\(\){var \w=\w.default.requireModule\("discord_spellcheck"\)\.Spellchecker,\w=new \w\(new \w\);return function\(\w\){null!=document\.body&&document\.body\.addEventListener\("input",function\(\w\){null!=\w\.target&&"string"==typeof \w\.target.value&&e.detectLocale\(\w\.target\.value\)},!0\)}\(\w\),\w}\)/,
            '',
          );
        }
      }

      // Electron compatibility (Universal)
      script = script.replaceAll(/"discord:\/\/"/g, `"oldcord://"`);

      // Title replacement
      function sanitize(js) {
        return js.replaceAll(/"/g, '"').replaceAll(/\n|\r/g, '');
      }
      script = script.replaceAll(
        /title:["']Discord["']/g,
        `title:"${sanitize(config.instance.name)}"`,
      );

      // TODO: Fix Discord text change in january-august 2018
      if (
        !window.release_date.endsWith('2018') ||
        (window.release_date.endsWith('2018') &&
          !(
            window.release_date.startsWith('january') ||
            window.release_date.startsWith('february') ||
            window.release_date.startsWith('march') ||
            window.release_date.startsWith('april') ||
            window.release_date.startsWith('may') ||
            window.release_date.startsWith('june') ||
            window.release_date.startsWith('july') ||
            window.release_date.startsWith('august')
          ))
      ) {
        function replaceDiscord(script) {
          const tokenizerRegex =
            /("(?:\\.|[^"\\])*")|('(?:\\.|[^'\\])*')|(`(?:\\.|[^`\\])*`)|(\/\/.*)|(\/\*[\s\S]*?\*\/)/g;

          return script.replace(tokenizerRegex, (match) => {
            if (match.startsWith('/') || match.startsWith('*')) {
              return match;
            }

            return match.split(/Discord/).join('Oldcord');
          });
        }

        script = replaceDiscord(script);
      }

      const inviteLink = config.custom_invite_url.replace('https://', '').replace('http://', '');
      const escapedLink = inviteLink.replace(/\./g, '\\.').replace(/\//g, '\\/'); //There was a bug with the developer portal where invites were improperly being replaced into jank regex expressions.

      // Set URLs
      script = script.replaceAll(/d3dsisomax34re.cloudfront.net/g, location.host);
      script = script.replaceAll(/status.discordapp.com/g, location.host);
      script = script.replaceAll(/cdn.discordapp.com/g, location.host);
      script = script.replaceAll(/discordcdn.com/g, location.host); // ??? DISCORDCDN.COM?!!11
      script = script.replaceAll(/discord.gg/g, escapedLink);
      script = script.replaceAll(/discordapp.com/g, location.host);
      script = script.replaceAll(/([a-z]+\.)?discord.media/g, location.host);

      script = script.replaceAll(/e\.exports=n\.p/g, `e.exports="${window.assets_cdn_url}/assets/"`);

      // Disable HTTPS in insecure mode (for local testing)
      if (location.protocol !== 'https')
        script = script.replaceAll('https://', location.protocol + '//');

      // Do NOT interact with sentry. Better to error than send telemetry.
      script = script.replaceAll('sentry.io', '0.0.0.0');
    }

    
    // Make fields consistent
    if (window.release_date.endsWith('_2015')) script = script.replaceAll('.presence.', '.presences.');

    // Use unified UserSearch worker script
    window.userSearchWorker = function () {
      const wwScript = `importScripts("${window.assets_cdn_url}/assets/UserSearch.worker.js");`;
      return URL.createObjectURL(new Blob([wwScript], { type: 'text/javascript' }));
    };
    script = script.replace(/n\.p\+"[a-z0-9]+\.worker\.js"/, `window.userSearchWorker()`);

    // Enable april fools @someone experiment
    if (window.release_date === 'april_1_2018' || window.release_date === 'april_23_2018')
      script = script.replaceAll('null!=e&&e.bucket!==f.ExperimentBuckets.CONTROL', 'true');

    // Replace text
    function replaceMessage(name, oldValue, value) {
      script = script.replaceAll(new RegExp(`${name}:".*?"`, 'g'), `${name}:"${value}"`);
      if (oldValue) script = script.replaceAll(new RegExp(`"${oldValue}"`, 'gi'), `"${value}"`);
    }
    replaceMessage('FORM_LABEL_SERVER_REGION', 'Server Region', 'Server Era');
    replaceMessage('ONBOARDING_GUILD_SETTINGS_SERVER_REGION', 'Server Region', 'Server Era');
    replaceMessage('REGION_SELECT_HEADER', null, 'Select a server era (build compatibility range)');
    replaceMessage(
      'REGION_SELECT_FOOTER',
      null,
      "The client's build year must match the selected era (e.g., 2015-2016, 2015-2017, 2015-2018) to enable server features. Unsure? Select 'Everything' to allow all client builds to access your server.",
    );

    // Custom flags patch
    if (!window.release_date.endsWith('_2015')) {
      script = script.replace(
        /("\.\/sydney\.png".*?e\.exports=)\w/,
        '$1(f)=>`${window.assets_cdn_url}/flags/${f.substring(2)}`',
      );
    }

    // Remove useless unknown-field error
    if (kind === 'root')
      script = script.replace("if(!this.has(e))throw new Error('", "if(!this.has(e))return noop('");

    if (window.release_date.endsWith('_2019')) {
      // Lazily fix 2019. We don't implement user affinities.
      script = script.replaceAll('f.default.getUserAffinitiesUserIds().has(t.id)', 'false');
      script = script.replaceAll(/\w\.userAffinties/g, '[]');
    }

    // Remove VIDEO_PROVIDER_CHECK_UNIX_TIMESTAMP hack
    script = script.replace('1492472454139', '0');

    script = script.replaceAll(
      `OAUTH2_AUTHORIZE:"/api/oauth2/authorize"`,
      `OAUTH2_AUTHORIZE:"/oauth2/authorize"`,
    ); //why does this have /api/ appended but other oauth2 urls dont?
    //Just some last minute housekeeping ^

    // Just for visual verification that it is ptached by Oldcord LMAO

    script = script.replace("returnt", "return t") //bug with voice because of patcher on 2015-2016
    script += '\n// Oldcord Patched';

    return script;
  },
};

export { patcher };

//{"op":12,"d":{"audio_ssrc":3582261968,"video_ssrc":1997794597}}
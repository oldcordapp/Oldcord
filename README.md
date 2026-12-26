![Herple...](/.assets/hurple.png)

<!-- Oldcord: bring back the past -->

# OldcordV4

An open-source reimplementation of the old (2015-2018) Discord backend, including an on-demand client patcher. <br>
Contributions are highly encouraged! We'd love your help to clean and refactor the codebase!

## ⚠️ Important Notices

**Database Migrations**:

- Since V4 is now live, anyone who had a Database created from when V3 was still active, needs to drop their whole setup and make a new database.

**Configuration File**:

- **Always ensure your config.json file matches the structure and entries in config.example.json when you pull new updates.** Instances created before November 14, 2026, must update their configuration file to the new format to function.

**Node.js update**:

- **Please update your Node.js version to either the latest LTS version or the latest version.** This is because of the new Selector update requiring the latest Node.js version to build.

**Help Wanted**! <br>
There are some features we need help with, if you're up for the task, feel free to submit a PR!

- The other social media platforms (not just Twitch) for account connections
- Full fledged Discord mod to replace the current patching system (Oldplunger)
- Admin panel

## Project Status & Features

**Support Status for Features from Client Year**:

- 🟢 **2015 - 2016**: Full support.
- 🟢 **2017 - 2018**: Full support.
- ❎ **2019+**: No plans for support.

**Voice & Video**:

- **Voice**: 🟢 Functional via WebRTC P2P, standard WebRTC (Firefox/Chrome browser), and UDP (Desktop Client/Bots).
  - **Note**: Running Oldcord behind a firewall like Cloudflare would not work well with UDP (affecting both standard WebRTC and Desktop Client) and will disconnect upon joining unless [MediaProxyAgent](https://git.dere.net/oldcord/MediaProxyAgent) has been set up and configured in `config.json`.
- **Video**: 🟢 Supported.
- **Moderation Features**: 🟢 Server mute and deafen are supported.

**Alternative Clients**:

- **Quick note**: Creating/editing servers, editing profile options and other things might cause issues due to our focus on v2-v6 and supporting multiple different API versions.
- **Compatibility**:
  - **Fermi**: 🟢 Mostly functional. Work in progress
  - **Flicker**: 🟢 Completely functional with what it supports.

**Mobile Clients**:

- **Compatibility**:
  - **Android Discord Kotlin (2015-2022)**: 🟠 Work in progress.
  - **Android Discord React Native (2022+)**: ❎ No plans for support.
  - **iOS Discord React Native (2015+)**: ❎ No plans for support due to needing a Jailbroken device.

**Desktop Client**:

- **Note**: We only support the latest Discord desktop clients (Stable, PTB, Canary, Development) or ones that repackaged from it. Older versions are not recommended.
- **Compatibility**: 🟠 Work in progress

## Setup Guide

**Prerequisites**:

- A running PostgreSQL server.
- Node.js and npm.

**Installation**:

1. **Setup the Database**: Create a new database via PgAdmin or commandline for PostgreSQL, make sure this database (user & password login as well) matches what's in your future .env file.
2. **Install Dependencies**: In the project directory, run the command `npm install`.
3. **Configure**: Copy `config.example.json` to a new file named `config.json`. Edit the values to match your setup (See the configuration section below for further details).
4. **Authorize**: Copy `.env_example` to a new file named `.env`. Edit the values to match your database login and RTC Server secret key (If changed - which is recommended behaviour).
5. **Start the Server**: Run the command `npm run start`.

**Configuration** (`config.json`):

- `custom_invite_url`: Sets the domain for your instance's invite links (e.g., setting it to example.com will make it so every invite has the prefix example.com - similar to discord.gg)
- `Google reCAPTCHA`: To enable, provide a `site_key`, `secret_key` and change `enabled` to `true`. Do the opposite (`enabled` to `false`) to disable.
  - **IMPORTANT**: The default keys are for demo purposes, **all answers will be marked as valid**, you MUST change these for a production environment.
- `integration_config`: Manages in-app connections (e.g, Twitch). You'll need to create developer applications on these platforms (like Twitch) to get a `client_id` and `client_secret`.
  ```json
    "integration_config" : [{
      "platform" : "twitch",
      "client_id" : "client_id",
      "client_secret" : "client_secret",
      "redirect_uri" : "https://staging.oldcordapp.com/api/connections/twitch/callback"
    }]
  ```
- `trusted_users`: An array of user IDs that bypass short-term rate limits. Useful for bots.
- `instance_flags`: An array of strings to enable special features or restrictions:
  - `NO_REGISTRATION`: Blocks new user sign-ups.
  - `NO_GUILD_CREATION`: Prevents users from creating new guilds.
  - `NO_INVITE_USE`: Stops users from joining guilds via invites.
  - `NO_INVITE_CREATION`: Stops users from creating invites on the instance.
  - `INFINITE_BOOSTS`: For those who connect with clients that support boosting. Allows them to boost a guild infinitely.
  - `EMBED_URLS`: Required to fetch & embed urls sent in the chat.
  - `HARDENED_SUPERPROPS_CHECKS`: Improved X-Super-Properties security & validation checks.
  - `VERIFIED_EMAIL_REQUIRED`: Requires a verified email to do most things on the instance.
  - `ANONYMIZE_MESSAGES`: When an account is deleted, keep its messages and show them as "Deleted User" instead of deleting them.
  - `SYNC_ONLY`: Op 14s only sync. A bit more stable than manual INSERT/DELETE payloads but not as faithful to how Discord operates.
  - `MFA_FOR_ADMIN`: MFA is required for admins to do anything in the admin panel. MFA with staff is buggy so that's why it's a flag.
  - `FRIENDSHIP_FOR_DM`: Forces users to be friends with an individual to dm them.
  - `VERIFIED_PHONE_REQUIRED`: Requires a verified phone number to do most things on the instance.
  - `BYPASS_GUILD_VERIF_LEVEL_1`: Bypasses the 1st guild verification level before a requester can do something in a guild. (Such as if they just joined, etc).
  - `BYPASS_GUILD_VERIF_LEVEL_2`: Bypasses the 2nd guild verification level before a requester can do something in a guild. (Such as if they just joined, etc).
  - `BYPASS_GUILD_VERIF_LEVEL_3`: Bypasses the 3rd guild verification level before a requester can do something in a guild. (Such as if they just joined, etc).
  - `BYPASS_GUILD_VERIF_LEVEL_4`: Bypasses the 4th guild verification level before a requester can do something in a guild. (Such as if they just joined, etc).
  - `autojoin:GUILDID` - Automatically makes new users join a specific guild upon registration (e.g., `"autojoin:1413791197947867136"`)
- `includePortInUrl`: If set to `false` will force the server to use ports 443/80 instead of the instance port. Good for reverse proxies.
- `includePortInWsUrl`: If set to `false` will force the server gateway to use ports 443/80 instead of the instance port. Good for reverse proxies.
- `klipy_api_key`: Needed if you want `/tenor` support. You can get an API key [here](https://klipy.com/developers).
- `auto_embed_urls`: Set to `true` if you want urls included in message content to automatically embed.

## FAQ

**What is WebRTC P2P?**

- WebRTC P2P is a peer-to-peer voice protocol found in 2017-2018 Discord clients. As far as we're aware, it was never officially used, it works by relaying connection data directly between users in a call.
- Because this protocol is **peer-to-peer**, **it will expose your IP address to other users** in the call. **It is highly recommended to use a VPN with this feature.**

## Acknowledgements

Without these awesome people & resources, Oldcord wouldn't be possible.

- **ziad87**: Hummus2 source code for token generation, permissions and sessions.
- **discord.js**: Snowflake implementation.
- **unkn0w**: Disposable email domain list.
- **Nebula Entertainment & Broadcasting LLC**: [Nebula Sans font](https://nebulasans.com/) - Drop in replacement for Whitney (Font which Discord used before 2022), used in the bootloader, build selector and admin panel for the pre-2022 Discord feel.
- **Spacebar**: [WebRTC media server implementation initial reference](https://github.com/spacebarchat/mediasoup-webrtc).
- **Google**: [Material Design Icons](https://fonts.google.com/icons).
- **SVGRepo**: [Businessman Wearing Tie With Exclamation Mark - Modified for Reports SVG](https://www.svgrepo.com/svg/109813/businessman-wearing-tie-with-exclamation-mark)
- **Discord**: Other SVGs, images, fonts, etc - for the base clients (before patches) & some parts of Selector/Admin panel. Discord Developer Portal also has documented API responses for this recreation. And also [erlpack](http://github.com/discord/erlpack).
- **Vencord**: Reference to build Oldplunger and it's logger class.
- **Cordwood**: Filter/Search functions for Oldplunger.

import globalUtils from '../globalutils.ts';
import { logText } from '../logger.ts';

const twitchConfig = globalUtils.config.integration_config.find((x) => x.platform == 'twitch');

interface TwitchTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token: string;
  scope: string[];
  token_type: string;
}

interface TwitchUser {
  id: string;
  login: string;
  display_name: string;
  type: string;
  broadcaster_type: 'partner' | 'affiliate' | '';
  description: string;
  profile_image_url: string;
  offline_image_url: string;
  view_count: number;
  email?: string;
  created_at: string;
}

interface TwitchUsersResponse {
  data: TwitchUser[];
}

class Twitch {
  private code: string;

  constructor(code: string) {
    this.code = code;
  }

  async getAccessToken(): Promise<string | null> {
    if (!twitchConfig) return null;

    const form = new FormData();
    form.append('client_id', twitchConfig.client_id);
    form.append('client_secret', twitchConfig.client_secret);
    form.append('code', this.code);
    form.append('grant_type', 'authorization_code');
    form.append('redirect_uri', twitchConfig.redirect_uri);

    try {
      const response = await fetch('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        body: form,
      });

      if (!response.ok) return null;

      const data = (await response.json()) as TwitchTokenResponse;
      return data.access_token;
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  }

  async getUser(access_token: string): Promise<TwitchUser | null> {
    if (!twitchConfig) return null;

    try {
      const response = await fetch('https://api.twitch.tv/helix/users', {
        headers: {
          'Client-ID': twitchConfig.client_id,
          Authorization: `Bearer ${access_token}`,
        },
      });

      if (!response.ok) return null;

      const data = (await response.json()) as TwitchUsersResponse;
      return data.data[0] ?? null;
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  }
}

export default Twitch;

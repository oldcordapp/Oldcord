import { readFileSync } from 'fs';
import nodemailer from 'nodemailer';

import ctx from '../context.ts';
import { replaceAll } from './globalutils.ts';
import { logText } from './logger.ts';

export interface EmailConfig {
  fromAddress: string;
  username?: string;
  password?: string;
  'api-key'?: string;
  platform?: string;
  host?: string;
  enabled: boolean;
  max_per_timeframe: number;
  timeframe_ms: number;
  ratelimiter_modifier: number;
}

class Emailer {
  private max_per_timeframe: number;
  private timeframe_ms: number;
  private config: EmailConfig;
  private ratelimiter_modifier: number;

  private ratelimited = false;
  private ratelimitedWhen: number | null = null;
  private sentRLNotice = false;
  private outNumberPerTF = 0;

  constructor(config: EmailConfig) {
    this.config = config;
    this.max_per_timeframe = this.config.max_per_timeframe;
    this.timeframe_ms = this.config.timeframe_ms; // 1000 * 60 * 60 * 24; as default
    this.ratelimiter_modifier = this.config.ratelimiter_modifier;

    setInterval(() => {
      if (this.ratelimited && this.ratelimitedWhen !== null) {
        this.ratelimited =
          Date.now() - this.ratelimitedWhen < this.timeframe_ms * this.ratelimiter_modifier;

        if (!this.ratelimited) {
          this.ratelimitedWhen = null;
          this.outNumberPerTF = 0;
          logText('Out of configured ratelimit. Able to send e-mails again.', 'EMAILER');
          this.sentRLNotice = false;
        }
      }

      if (!this.ratelimited && this.outNumberPerTF > this.max_per_timeframe) {
        this.ratelimited = true;
        this.ratelimitedWhen = Date.now();
      }

      if (this.ratelimited && !this.sentRLNotice) {
        logText(
          `Hit configured e-mail ratelimit - Will be able to send e-mails again in ~${Math.round(
            this.timeframe_ms * this.ratelimiter_modifier,
          ).toString()}ms.`,
          'EMAILER',
        );
        this.sentRLNotice = true;
      }
    }, this.timeframe_ms);
  }

  async trySendEmail(to: string, subject: string, content: string): Promise<boolean> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.ratelimited || !this.config || !this.config.enabled || !this.config.platform)
        return false;

      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.config.platform?.toLowerCase() === 'brevo') {
        const mailOptions = {
          sender: { email: this.config.fromAddress },
          to: [{ email: to }],
          subject: subject,
          htmlContent: content,
        };

        const result = await fetch('https://api.brevo.com/v3/smtp/email', {
          headers: {
            'Content-Type': 'application/json',
            'api-key': this.config['api-key'],
          },
          method: 'POST',
          body: JSON.stringify(mailOptions),
        });

        if (!result.ok) return false;

        this.outNumberPerTF++;
        return true;
      } else if (this.config.platform.toLowerCase() === 'mailinabox') {
        const transporter = nodemailer.createTransport({
          host: this.config.host,
          port: 587,
          secure: false,
          auth: {
            user: this.config.username,
            pass: this.config.password,
          },
        });

        await transporter.sendMail({
          from: this.config.fromAddress,
          to: to,
          subject: subject,
          html: content,
        });

        this.outNumberPerTF++;
        return true;
      }

      return false;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  }

  private getBaseTemplate(
    templatePath: string,
    emailToken: string,
    account: {
      username: string;
      discriminator: string;
    },
  ): string {
    let html = readFileSync(templatePath, 'utf8');

    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    const cdn = (ctx.config?.assets_cdn_url || 'https://cdn.oldcordapp.com').replace(/\/+$/, '');
    const cdnUrl = /^https?:\/\//i.test(cdn) ? cdn : `https://${cdn}`;

    html = replaceAll(html, '[protocol]://[assets_cdn_url]', cdnUrl);

    const replacements: Record<string, string> = {
      '[username]': account.username,
      '[discriminator]': account.discriminator,
      '[instance]': ctx.config?.instance.name ?? 'Oldcord',
      '[protocol]': ctx.config?.secure ? 'https' : 'http',
      '[assets_cdn_url]': cdnUrl.replace(/^https?:\/\//i, ''),
      '[domain]': ctx.full_url,
      '[ffnum]': '2',
      '[email_token]': emailToken,
      '[fftext]':
        'The bushes and clouds in the original Super Mario Bros are the same sprite recolored.',
      '[address]': '401 California Dr, Burlingame, CA 94010',
    };

    for (const [key, value] of Object.entries(replacements)) {
      html = replaceAll(html, key, value);
    }

    return html;
  }

  async sendRegistrationEmail(
    to: string,
    emailToken: string,
    account: {
      username: string;
      discriminator: string;
    },
  ): Promise<boolean> {
    try {
      const htmlContent = this.getBaseTemplate(
        './www_static/assets/emails/verify-email.html',
        emailToken,
        account,
      );

      return await this.trySendEmail(to, 'Verify Email', htmlContent);
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  }

  async sendForgotPassword(
    to: string,
    emailToken: string,
    account: {
      username: string;
      discriminator: string;
    },
  ): Promise<boolean> {
    try {
      const htmlContent = this.getBaseTemplate(
        './www_static/assets/emails/password-reset-request-for-discord.html',
        emailToken,
        account,
      );

      return await this.trySendEmail(
        to,
        `Password Reset Request for ${ctx.config?.instance.name ?? 'Oldcord Instance'}`,
        htmlContent,
      );
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  }
}

export default Emailer;

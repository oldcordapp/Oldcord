import type { RateLimitInfo } from 'express-rate-limit';

import type { Account } from '../account.ts';
import type { Application as BotApplication } from '../application.ts';
import type { Channel } from '../channel.ts';
import type { Guild, GuildSubscription } from '../guild.ts';
import type { Invite } from '../invite.ts';
import type { Member } from '../member.ts';
import type { Message } from '../message.ts';
import type { Role } from '../role.ts';
import type { StaffDetails } from '../staff.ts';
import type { User } from '../user.ts';
import type { Webhook } from '../webhook.ts';

declare global {
  namespace Express {
    interface Request {
      rateLimit?: RateLimitInfo;
      client_build: string;
      client_build_date: Date;
      plural_recipients?: boolean;
      channel_types_are_ints?: boolean;
      account: Account;
      member: Member;
      role: Role;
      instance_invite?: string;
      application: BotApplication;
      fingerprint: string;
      is_staff: boolean;
      apiVersion: number;
      subscription: GuildSubscription;
      invite: Invite;
      staff_details: StaffDetails;
      user_staff_details: StaffDetails;
      channel_types_are_ints: boolean;
      cannot_pass: boolean;
      files: Express.Multer.File[];
      is_staff: boolean;
      is_user_staff: boolean;
      guild: Guild;
      recipient: User;
      user: Account; //Would use User here but Accounts have relationships attached to them, which we may need in further logic.
      user_id: string;
      channel: Channel;
      webhook: Webhook;
      message: Message;
      plural_recipients: User[];
    }
    interface Response {
      json: (body: unknown) => Response;
    }
  }
}

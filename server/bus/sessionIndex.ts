import type { Session } from '../types/session.ts';
import { type BusHandler, type EventBus, subjects } from './types.ts';

class SessionIndex {
  private bus: EventBus | null = null;
  private handler: BusHandler | null = null;

  private byUser = new Map<string, Set<Session>>();
  private byGuild = new Map<string, Set<Session>>();
  private guildsOf = new Map<Session, Set<string>>();
  private unsubscribers = new Map<string, () => void>();

  attach(bus: EventBus, handler: BusHandler) {
    this.bus = bus;
    this.handler = handler;
  }

  addSession(session: Session) {
    if (session.type !== 'gateway') return;

    this.add(this.byUser, session.user.id, session, subjects.user(session.user.id));

    if (!this.guildsOf.has(session)) this.guildsOf.set(session, new Set());
  }

  addGuilds(session: Session, guildIds: Iterable<string>) {
    for (const guildId of guildIds) {
      this.addGuild(session, guildId);
    }
  }

  addGuild(session: Session, guildId: string) {
    if (session.type !== 'gateway') return;

    let guilds = this.guildsOf.get(session);

    if (!guilds) {
      guilds = new Set();
      this.guildsOf.set(session, guilds);
    }

    if (guilds.has(guildId)) return;

    guilds.add(guildId);
    this.add(this.byGuild, guildId, session, subjects.guild(guildId));
  }

  removeGuild(session: Session, guildId: string) {
    const guilds = this.guildsOf.get(session);

    if (!guilds?.delete(guildId)) return;

    this.remove(this.byGuild, guildId, session, subjects.guild(guildId));
  }

  removeSession(session: Session) {
    const guilds = this.guildsOf.get(session);

    if (guilds) {
      for (const guildId of guilds) {
        this.remove(this.byGuild, guildId, session, subjects.guild(guildId));
      }
    }

    this.guildsOf.delete(session);
    this.remove(this.byUser, session.user.id, session, subjects.user(session.user.id));
  }

  sessionsForUser(userId: string): Session[] {
    return [...(this.byUser.get(userId) ?? [])];
  }

  sessionsForGuild(guildId: string): Session[] {
    return [...(this.byGuild.get(guildId) ?? [])];
  }

  stats() {
    return {
      users: this.byUser.size,
      guilds: this.byGuild.size,
      subscriptions: this.unsubscribers.size,
    };
  }

  private add(map: Map<string, Set<Session>>, key: string, session: Session, subject: string) {
    let set = map.get(key);

    if (!set) {
      set = new Set();
      map.set(key, set);

      if (this.bus && this.handler) {
        this.unsubscribers.set(subject, this.bus.subscribe(subject, this.handler));
      }
    }

    set.add(session);
  }

  private remove(map: Map<string, Set<Session>>, key: string, session: Session, subject: string) {
    const set = map.get(key);

    if (!set) return;

    set.delete(session);

    if (set.size === 0) {
      map.delete(key);
      this.unsubscribers.get(subject)?.();
      this.unsubscribers.delete(subject);
    }
  }
}

export const sessionIndex = new SessionIndex();

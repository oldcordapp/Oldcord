import type { Bot } from "./bot.ts";
import type { User } from "./user.ts";

export interface Application {
    id: string;
    name: string;
    owner: User;
    bot?: Bot | undefined;
    icon: string | null;
    description: string;
    redirect_uris: string[];
    rpc_application_state: number;
    rpc_origins?: string[];
    secret: string;
};
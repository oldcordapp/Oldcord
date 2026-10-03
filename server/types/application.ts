import type { User } from "./user.ts";

export interface Application {
    id: string;
    owner: User;
}; //to-do expand on this some more
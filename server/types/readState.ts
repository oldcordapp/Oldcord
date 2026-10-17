export interface ReadState {
  id: string;
  mention_count: number;
  last_message_id: string | null;
  last_pin_timestamp: string | null;
}
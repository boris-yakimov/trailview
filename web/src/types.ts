export type Category = "signin" | "write" | "read" | "data" | "error";
/** Audit classification from the API: read = browsing, hidden by default. */
export type Action = "signin" | "read" | "create" | "change" | "delete";

export interface TrailEvent {
  sk: string;
  eventId: string;
  eventTime: string;
  username?: string;
  userId?: string;
  accountId?: string;
  targetAccountId?: string;
  recipientAccountId?: string;
  permissionSet?: string;
  sessionKey?: string;
  region?: string;
  eventSource: string;
  eventName: string;
  eventType?: string;
  readOnly: boolean;
  category: Category;
  action?: Action;
  console?: boolean;
  resources?: string[];
  sourceIp?: string;
  userAgent?: string;
  errorCode?: string;
  errorMessage?: string;
  requestParameters?: string;
  paramsTruncated?: boolean;
  rawKey?: string;
}

export interface UserSummary {
  user: string;
  username?: string;
  userId?: string;
  displayName?: string;
  email?: string;
  firstSeen?: string;
  lastSeen?: string;
  eventCount?: number;
  accounts?: string[];
}

export interface EventsPage {
  events: TrailEvent[];
  cursor: string | null;
}

export type Accounts = Record<string, string>;

export type FnContext = { installContext?: string; principal?: { accountId?: string }; accountId?: string };

/** "ari:cloud:jira::site/<cloudId>" → cloudId (needed to build Teamwork Graph ARIs). */
export function cloudIdOf(ctx: FnContext | undefined): string | undefined {
  const m = /site\/([0-9a-f-]{36})/i.exec(ctx?.installContext ?? "");
  return m ? m[1] : undefined;
}

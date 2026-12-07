// prompit_email.ts
// Email (v12.50): the operator's instructions by email, to a separate Gmail account for PROMPIT (the operator, 9 October
// 2026: "Both" a support inbox and a Prop's inbox, "Yes, Gmail", then "b-e: yes": an @address in the subject, else the
// default Prop; no commands by email). The courier sorts the account's new mail by its headers and writes what came from
// one of the operator's own addresses, authenticated by Gmail itself, into its own email-in/; this module routes each to
// ONE Prop's inbox/email/, where everything is as for a Discord Prop channel (prompit_support.ts, EMAIL_CH): the batch,
// the retries, the hand-over to a running task, the held replies, the settling. Everyone else's mail is support, taken by
// the support queue (prompit_support.ts), never here. Nothing in an email is a command, and nothing here sends anything:
// an @address that names no Prop goes to the default Prop, said in the file, and no automatic answer is mailed. No model
// can write email-in/ (outside every project) nor any inbox/email/. Nothing here may import from prompit_server.ts or the
// run core.

import { state, EMAIL_ADDRESS_RE, type HallMember } from "./prompit_state.ts";
import { loopAudit } from "./prompit_record.ts";
import { EMAIL_CH, courierEpochOf, takeCourierEpoch, inboxPlace } from "./prompit_support.ts";
import { joinPath, writeFileAtomic, statSafe } from "./prompit_core.ts";
import { safeTarget } from "./prompit_paths.ts";
import { messageAttachments, carryImages, routedImageFields, dropImagesOf, sweepOrphanImages } from "./prompit_images.ts";
import { discordReaderOf } from "./prompit_propstate.ts";

/** The courier's folder for the operator's emails, in its own folder (courier/email.ts EMAIL_IN_DIR; pinned by a test). */
export const EMAIL_IN = "email-in";

/** Where an instruction goes: the Prop its subject names with an @address first (after any Re:, Fwd: and the like), else
 *  the default Prop. `unknown` is an @address that names no Prop (it goes to the default, said). Pure. */
export function emailRoute(subject: string, members: HallMember[], dflt: string): { member: HallMember; named: boolean; unknown?: string } | null {
  const fallback = members.find((m) => m.project === dflt) ?? members[0];
  if (!fallback) return null;
  const s = subject.replace(/^\s*((re|fwd?|aw|sv|wg|tr|antw)\s*(\[\d+\])?\s*:\s*)+/i, "").trim();
  const m = /^@([A-Za-z0-9][A-Za-z0-9_-]{0,31})\b/.exec(s);
  if (!m) return { member: fallback, named: false };
  const addr = m[1].toLowerCase();
  const hit = members.find((x) => x.address === addr);
  return hit ? { member: hit, named: true } : { member: fallback, named: false, unknown: addr };
}

const keptSaid = new Set<string>();

/** Take what the courier wrote in email-in/ (v12.50): route each email to its Prop's inbox/email/<number>.json. A file is
 *  deleted once routed; one that cannot be placed now stays, said once a launch. Never throws for one bad file. */
export function emailIntake(courierDir: string): { routed: number; dropped: number } {
  const res = { routed: 0, dropped: 0 };
  const dir = joinPath(courierDir, EMAIL_IN);
  let names: string[] = [];
  try { names = [...Deno.readDirSync(dir)].filter((e) => e.isFile && /^e\d{1,15}\.json$/.test(e.name)).map((e) => e.name).sort((a, b) => Number(a.slice(1, -5)) - Number(b.slice(1, -5))); } catch { return res; }
  // v12.53: an image whose email was taken away goes too, once it is old enough.
  sweepOrphanImages(dir);
  if (!names.length) return res;
  const em = state().connectors?.email;
  const gone = (name: string, why: string) => {
    try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, name.slice(0, -5)); } catch { /* next time */ }
    loopAudit("_install", "email-intake", `${name} dropped: ${why}`);
    res.dropped++;
  };
  const keep = (name: string, why: string) => {
    if (keptSaid.has(name)) return;
    keptSaid.add(name);
    loopAudit("_install", "email-intake", `${name} kept: ${why}`);
  };
  for (const name of names) {
    if (!em || !em.enabled || !em.mine.length || !em.members.length) { keep(name, "Email is off, or reaches no Prop"); continue; }
    let o: Record<string, unknown>;
    try {
      const p = joinPath(dir, name);
      if ((statSafe(p)?.size ?? 0) > 200_000) { gone(name, "larger than an instruction can be"); continue; }
      o = JSON.parse(Deno.readTextFileSync(p));
    } catch { gone(name, "not a readable email"); continue; }
    const id = String(o?.message_id ?? "");
    if (!o || typeof o !== "object" || o.from !== "email" || `${id}.json` !== name) { gone(name, "not an email from the courier"); continue; }
    const author = String(o.author ?? "").trim().toLowerCase();
    // The courier takes only the operator's own, authenticated; checked again here, against the list as it is now.
    if (!EMAIL_ADDRESS_RE.test(author) || !em.mine.includes(author)) { gone(name, "its author is not one of your addresses (DEPLOY, Email)"); continue; }
    const subject = typeof o.subject === "string" ? o.subject.slice(0, 300) : "";
    const route = emailRoute(subject, em.members, em.project);
    if (!route) { keep(name, "Email reaches no Prop"); continue; }
    const pname = discordReaderOf(route.member.project);
    const root = pname ? state().projects[pname] : null;
    const num = id.slice(1);
    if (!pname || !root || !safeTarget(root, `inbox/email/${num}.json`)) { keep(name, `@${route.member.address}'s folder is not registered or cannot take it`); continue; }
    // v12.75 (review g5 K1): which run of the courier's numbering "e<n>" is in, against the place this Prop's folder reads from
    // (takeCourierEpoch); a batch of the old numbering still being worked holds it back.
    const epoch = courierEpochOf(o);
    const took = takeCourierEpoch(EMAIL_CH, pname, epoch, Date.now());
    if (!took.ok) { keep(name, took.why); continue; }
    // The email as it is filed here. v12.75 (review g5 K1a): its name in the inbox. A name taken in the inbox or its settled/ by
    // ANOTHER email (the old numbering's) was read as "routed already": the new email was audited as routed and deleted unfiled.
    // It is filed under a free name now, said in the audit; the same email handed over again is still taken once. With an epoch
    // the names also rise in arrival order (a number in a gap of the old numbering, or below a batch in flight, is filed above
    // them): the place kept is the highest settled, and a lower name arriving later would be skipped for good.
    const body = {
      from: "email", message_id: id, author, author_name: String(o.author_name ?? "").slice(0, 64), at: String(o.at ?? "").slice(0, 40),
      date: String(o.date ?? "").slice(0, 80), subject, text: typeof o.text === "string" ? o.text.slice(0, 20_000) : "",
    };
    const place = inboxPlace(EMAIL_CH, root, pname, num, (ex) => ["message_id", "author", "at", "date", "subject"].every((k) => ex[k] === (body as Record<string, unknown>)[k]), !!epoch, Date.now());
    const target = place ? safeTarget(root, `inbox/email/${place.name}.json`) : null;
    if (!place || !target) { keep(name, `its number is taken in @${route.member.address}'s inbox/email/ by another email, and a free one cannot be settled now (the record of where it reads from cannot be read)`); continue; }
    if (!place.again) {
      try {
        Deno.mkdirSync(joinPath(root, "inbox/email"), { recursive: true });
        // v12.53: its images first (checked again: the name, a plain file, the size, its own bytes), named for the
        // file the email has here (e12 is 12.json, so 12-1.png), then the email's own file.
        const inboxDir = safeTarget(root, "inbox/email");
        const carried = inboxDir ? carryImages(dir, id, inboxDir, place.name, messageAttachments(dir, id, o)) : [];
        writeFileAtomic(target, JSON.stringify({
          ...body,
          routed_to: route.member.address, ...(route.named ? {} : { routed_by: route.unknown ? `the default: @${route.unknown} names no Prop` : "the default" }),
          ...routedImageFields(carried, o),
        }, null, 2) + "\n");
      } catch (e) { keep(name, `it could not be written into @${route.member.address}'s inbox/email/ (${(e as Error).name})`); continue; }
    }
    loopAudit(pname, "email-route", `${id} from ${author}: to @${route.member.address}${route.named ? "" : route.unknown ? ` (the default: @${route.unknown} names no Prop)` : " (the default)"}${place.again ? `; filed already as inbox/email/${place.name}.json, not written twice` : place.renamed ? `; its number was taken by another email, or is not above the place already read, so it is filed as inbox/email/${place.name}.json` : ""}`);
    try { Deno.removeSync(joinPath(dir, name)); dropImagesOf(dir, id); } catch { /* routed already: the copy is there, and is not written twice */ }
    res.routed++;
  }
  return res;
}

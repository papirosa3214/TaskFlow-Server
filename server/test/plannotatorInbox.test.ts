import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plannotatorTickets, plannotatorWebURL, resetPlannotatorCacheForTests } from "../src/lib/plannotatorInbox.js";

const dir = mkdtempSync(join(tmpdir(), "tf-plannotator-"));
const stateFile = join(dir, "inbox.json");
const missingFile = join(dir, "no-such-inbox.json");

function inboxState(port: number, tailscaleUrl?: string) {
    writeFileSync(stateFile, JSON.stringify({
        v: 1, pid: 1, port, url: `http://localhost:${port}/`,
        ...(tailscaleUrl ? { tailscale: { url: tailscaleUrl, error: null, https_port: port } } : {}),
    }));
}

function stubInbox(payload: unknown) {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => payload });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
}

describe("plannotatorInbox", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        resetPlannotatorCacheForTests();
        vi.stubEnv("PLANNOTATOR_INBOX_STATE_FILE", stateFile);
        vi.stubEnv("PLANNOTATOR_INBOX_WEB_URL", "");
        vi.stubEnv("PLANNOTATOR_LEGACY_WEB_BASE", "http://192.0.2.110:45704/");
    });
    afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

    it("returns the configured original inbox even if there are no waiting letters", async () => {
        vi.stubEnv("PLANNOTATOR_INBOX_WEB_URL", "https://review.private.example:45703/editor/#thread=old");
        inboxState(46343, "https://other.invalid/");
        const fetchMock = stubInbox({ sections: [] });
        expect(await plannotatorTickets()).toEqual([]);
        expect(plannotatorWebURL()).toBe("https://review.private.example:45703/editor/");
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("reads rotating HTTPS base without a pending letter", () => {
        inboxState(46343, "https://box.example.invalid:46343/#project=old");
        expect(plannotatorWebURL()).toBe("https://box.example.invalid:46343/");
    });

    it("reads the current port and the ts.net link from the Inbox's own inbox.json", async () => {
        inboxState(46343, "https://box.example.invalid:46343/");
        const fetchMock = stubInbox({
            sections: [{ id: "waiting", threads: [{ thread_id: "w1", subject: "s" }] }],
        });
        const [ticket] = await plannotatorTickets();
        expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:46343/api/inbox/threads", expect.anything());
        expect(ticket.link).toBe("https://box.example.invalid:46343/#thread=w1");
    });

    it("keeps the local API but points private links to the configured HTTPS host", async () => {
        vi.stubEnv("PLANNOTATOR_INBOX_WEB_URL", "https://review.private.example:45703/editor/");
        inboxState(46343);
        const fetchMock = stubInbox({
            sections: [{ id: "waiting", threads: [{ thread_id: "a+b/ c", project_id: "x & y" }] }],
        });
        const [ticket] = await plannotatorTickets();
        expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:46343/api/inbox/threads", expect.anything());
        expect(ticket.link).toBe("https://review.private.example:45703/editor/#project=x+%26+y&thread=a%2Bb%2F+c");
    });

    it("falls back to the old port and LAN link when there is no inbox.json", async () => {
        vi.stubEnv("PLANNOTATOR_INBOX_STATE_FILE", missingFile);
        const fetchMock = stubInbox({
            sections: [{ id: "waiting", threads: [{ thread_id: "w2" }] }],
        });
        const [ticket] = await plannotatorTickets();
        expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:45703/api/inbox/threads", expect.anything());
        expect(ticket.link).toBe("http://192.0.2.110:45704/#thread=w2");
    });

    it("does not advertise a loopback-only browser URL to the phone", () => {
        vi.stubEnv("PLANNOTATOR_INBOX_STATE_FILE", missingFile);
        vi.stubEnv("PLANNOTATOR_LEGACY_WEB_BASE", "");
        expect(plannotatorWebURL()).toBeNull();
    });

    it("ignores a bogus port in inbox.json", async () => {
        writeFileSync(stateFile, JSON.stringify({ port: "not-a-port" }));
        const fetchMock = stubInbox({ sections: [] });
        await plannotatorTickets();
        expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:45703/api/inbox/threads", expect.anything());
    });

    it("parses sections", async () => {
        inboxState(46343);
        stubInbox({
            sections: [
                { id: "quiet", threads: [{ thread_id: "q1", subject: "quiet", project: { name: "P" } }] },
                { id: "waiting", threads: [{ thread_id: "w1", subject: "waiting", project: { id: "p1", name: "Proj" }, latest_preview: "preview", author: { name: "A" }, waiting_since: "2026-01-01T00:00:00Z" }] },
            ],
        });
        const tickets = await plannotatorTickets();
        expect(tickets.length).toBe(1);
        expect(tickets[0].id).toBe("plannotator:w1");
        expect((tickets[0] as any).link).toContain("thread=w1");
    });

    it("returns [] on error", async () => {
        inboxState(46343);
        (globalThis as any).fetch = vi.fn().mockRejectedValue(new Error("boom"));
        const tickets = await plannotatorTickets();
        expect(tickets).toEqual([]);
    });
});

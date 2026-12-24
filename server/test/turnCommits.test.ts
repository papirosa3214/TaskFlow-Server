// Коммиты хода роли (владелец 19.11.2026): запоминаем SHA, появившиеся за ход
// в репозиториях, где роль работала, и отдаём их в сообщении чата.
//
// Проверяем на настоящем git-репозитории во временной папке: обёртка bash роли
// снимает HEAD до команды и сравнивает после, `git rev-list old..new` даёт ровно
// новые коммиты. Модель и сервер роли не запускаются.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildApp } from '../src/index.js';
import db, { withOwnerChatCreation } from '../src/db.js';
import { loadChatMessage } from '../src/lib/chatMessages.js';
import {
  _resetTurnCommitsForTests,
  beginTurnCommits,
  commandDirs,
  commitsForMessage,
  commitsForMessages,
  finishTurnCommits,
  repoRoot,
  withTurnCommitCapture,
} from '../src/runtime/turnCommits.js';

let app: any;
beforeAll(async () => { app = await buildApp(); });
afterAll(async () => { await app.close(); });

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'role',
  GIT_AUTHOR_EMAIL: 'role@example.com',
  GIT_COMMITTER_NAME: 'role',
  GIT_COMMITTER_EMAIL: 'role@example.com',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv }).trim();
}

function tempRepo(): string {
  const dir = path.join(os.tmpdir(), `tf-turn-commits-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'первый');
  return dir;
}

/** Инструмент bash роли: имя bash, тело — что сделала роль. */
function bashLike(body: () => Promise<unknown>) {
  return { name: 'bash', execute: async () => body() };
}

describe('Запоминание коммитов хода', () => {
  it('коммит, сделанный за ход, попадает в turn_commits и в сообщение', async () => {
    const repo = tempRepo();
    const turnId = `turn-${crypto.randomBytes(3).toString('hex')}`;
    const messageId = `msg-${crypto.randomBytes(3).toString('hex')}`;
    _resetTurnCommitsForTests();
    beginTurnCommits(turnId, { chatId: 'chat-1', taskId: null });
    const tool = withTurnCommitCapture(turnId, repo, bashLike(async () => {
      fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'правка роли');
      return { ok: true };
    }));
    await tool.execute('call-1', { command: 'git commit -m "правка роли"' });

    const rows = await finishTurnCommits(turnId, messageId, { chatId: 'chat-1' });
    expect(rows).toHaveLength(1);
    expect(rows[0].message_id).toBe(messageId);
    expect(rows[0].repo).toBe(fs.realpathSync(repo));
    expect(rows[0].sha).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(commitsForMessage(messageId)).toEqual([{ repo: rows[0].repo, sha: rows[0].sha }]);
  });

  it('ход без коммитов ничего не пишет', async () => {
    const repo = tempRepo();
    const turnId = `turn-${crypto.randomBytes(3).toString('hex')}`;
    beginTurnCommits(turnId, { chatId: 'chat-2' });
    const tool = withTurnCommitCapture(turnId, repo, bashLike(async () => ({ ok: true })));
    await tool.execute('call-1', { command: 'git status' });
    expect(await finishTurnCommits(turnId, 'msg-empty')).toEqual([]);
    expect(commitsForMessage('msg-empty')).toEqual([]);
  });

  it('команда с cd в другой репозиторий тоже учитывается', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-turn-commits-cwd-'));
    const repo = tempRepo();
    const turnId = `turn-${crypto.randomBytes(3).toString('hex')}`;
    const messageId = `msg-${crypto.randomBytes(3).toString('hex')}`;
    beginTurnCommits(turnId, { chatId: 'chat-3' });
    const tool = withTurnCommitCapture(turnId, outside, bashLike(async () => {
      fs.writeFileSync(path.join(repo, 'c.txt'), 'three\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'из другой папки');
      return { ok: true };
    }));
    await tool.execute('call-1', { command: `cd ${repo} && git commit -m "из другой папки"` });
    const rows = await finishTurnCommits(turnId, messageId);
    expect(rows).toHaveLength(1);
    expect(rows[0].sha).toBe(git(repo, 'rev-parse', 'HEAD'));
  });

  // Ревью 19.11.2026: `git rev-list old..new` записывал как «коммиты хода»
  // чужие коммиты — принесённые merge, pull и rebase. Своими считаются только
  // созданные самим ходом (записи reflog `commit:` / `commit (amend):`).
  it('merge чужой ветки не записывается как коммит хода', async () => {
    const repo = tempRepo();
    git(repo, 'checkout', '-q', '-b', 'other');
    fs.writeFileSync(path.join(repo, 'other.txt'), 'other\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'чужой коммит');
    git(repo, 'checkout', '-q', 'main');
    const turnId = `turn-${crypto.randomBytes(3).toString('hex')}`;
    const messageId = `msg-${crypto.randomBytes(3).toString('hex')}`;
    beginTurnCommits(turnId, { chatId: 'chat-merge' });
    const tool = withTurnCommitCapture(turnId, repo, bashLike(async () => {
      git(repo, 'merge', '--no-ff', 'other', '-m', 'влить чужую ветку');
      return { ok: true };
    }));
    await tool.execute('call-1', { command: 'git merge --no-ff other' });
    expect(await finishTurnCommits(turnId, messageId)).toEqual([]);
    expect(commitsForMessage(messageId)).toEqual([]);
  });

  it('перемотка на чужую ветку (pull без своих коммитов) не записывается', async () => {
    const repo = tempRepo();
    git(repo, 'checkout', '-q', '-b', 'other');
    fs.writeFileSync(path.join(repo, 'other.txt'), 'other\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'чужой коммит');
    git(repo, 'checkout', '-q', 'main');
    const turnId = `turn-${crypto.randomBytes(3).toString('hex')}`;
    beginTurnCommits(turnId, { chatId: 'chat-ff' });
    const tool = withTurnCommitCapture(turnId, repo, bashLike(async () => {
      git(repo, 'merge', '--ff-only', 'other');
      return { ok: true };
    }));
    await tool.execute('call-1', { command: 'git merge --ff-only other' });
    expect(await finishTurnCommits(turnId, 'msg-ff')).toEqual([]);
  });

  it('amend своего коммита запоминается новым SHA', async () => {
    const repo = tempRepo();
    const turnId = `turn-${crypto.randomBytes(3).toString('hex')}`;
    beginTurnCommits(turnId, { chatId: 'chat-amend' });
    const tool = withTurnCommitCapture(turnId, repo, bashLike(async () => {
      git(repo, 'commit', '-q', '--amend', '-m', 'первый, поправленный');
      return { ok: true };
    }));
    await tool.execute('call-1', { command: 'git commit --amend -m "первый, поправленный"' });
    const rows = await finishTurnCommits(turnId, 'msg-amend');
    expect(rows).toHaveLength(1);
    expect(rows[0].sha).toBe(git(repo, 'rev-parse', 'HEAD'));
  });

  it('папки из команды: рабочая, cd и git -C', () => {
    const dirs = commandDirs('cd /tmp/other && git -C /tmp/third commit -m x', '/base');
    expect(dirs).toContain('/base');
    expect(dirs).toContain('/tmp/other');
    expect(dirs).toContain('/tmp/third');
  });

  it('обычная папка репозиторием не считается', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-turn-commits-plain-'));
    expect(await repoRoot(plain)).toBeNull();
  });
});

describe('Таблица turn_commits', () => {
  it('повторный финал того же хода не плодит дубли', () => {
    const columns = db.prepare("PRAGMA table_info(turn_commits)").all() as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(['turn_id', 'message_id', 'chat_id', 'task_id', 'repo', 'sha', 'created_at']),
    );
    _resetTurnCommitsForTests();
    const turnId = `turn-dup-${crypto.randomBytes(3).toString('hex')}`;
    db.prepare('INSERT INTO turn_commits(id,turn_id,message_id,chat_id,task_id,repo,sha) VALUES(?,?,?,?,?,?,?)')
      .run(crypto.randomUUID(), turnId, 'msg-dup', 'chat-dup', null, '/repo', 'abc1234');
    db.prepare('INSERT OR IGNORE INTO turn_commits(id,turn_id,message_id,chat_id,task_id,repo,sha) VALUES(?,?,?,?,?,?,?)')
      .run(crypto.randomUUID(), turnId, 'msg-dup', 'chat-dup', null, '/repo', 'abc1234');
    const count = (db.prepare('SELECT COUNT(*) n FROM turn_commits WHERE turn_id = ?').get(turnId) as { n: number }).n;
    expect(count).toBe(1);
    expect(commitsForMessage('msg-dup')).toEqual([{ repo: '/repo', sha: 'abc1234' }]);
  });
});

describe("Поле commits в сообщении чата", () => {
  it("сообщение отдаёт коммиты своего хода, только чтение", async () => {
    const registered = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name: "Владелец", email: `turn-commits-${Date.now()}@test.local`, password: "password123" },
    });
    const owner = registered.json();
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(owner.user.id);
    const chatId = `chat-turn-commits-${crypto.randomBytes(3).toString("hex")}`;
    withOwnerChatCreation(owner.user.id, () =>
      db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,?,?,?)").run(chatId, "Коммиты хода", "group", owner.user.id),
    );
    db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chatId, owner.user.id);
    const messageId = `msg-api-${crypto.randomBytes(3).toString("hex")}`;
    db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,?,?)")
      .run(messageId, owner.user.id, "готово", "chat", chatId);
    db.prepare("INSERT INTO turn_commits(id,turn_id,message_id,chat_id,task_id,repo,sha) VALUES(?,?,?,?,?,?,?)")
      .run(crypto.randomUUID(), `chat:trigger-${messageId}`, messageId, chatId, null, "/srv/repo", "deadbee");

    const secondId = `msg-api2-${crypto.randomBytes(3).toString("hex")}`;
    db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,?,?,?)")
      .run(secondId, owner.user.id, "и это готово", "chat", chatId);
    db.prepare("INSERT INTO turn_commits(id,turn_id,message_id,chat_id,task_id,repo,sha) VALUES(?,?,?,?,?,?,?)")
      .run(crypto.randomUUID(), `chat:trigger-${secondId}`, secondId, chatId, null, "/srv/repo2", "c0ffee1");

    const message = loadChatMessage(messageId) as { commits: Array<{ repo: string; sha: string }> };
    expect(message.commits).toEqual([{ repo: "/srv/repo", sha: "deadbee" }]);
    expect(commitsForMessages([messageId, secondId]).get(secondId)).toEqual([{ repo: "/srv/repo2", sha: "c0ffee1" }]);

    const res = await app.inject({
      url: `/api/threads/${chatId}/messages`,
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(res.statusCode).toBe(200);
    const list = (res.json().messages ?? res.json()) as Array<{ id: string; commits?: unknown }>;
    expect(list.find((m) => m.id === messageId)?.commits).toEqual([{ repo: "/srv/repo", sha: "deadbee" }]);
    expect(list.find((m) => m.id === secondId)?.commits).toEqual([{ repo: "/srv/repo2", sha: "c0ffee1" }]);
  });
});

import { execFileSync } from "node:child_process";
import { chatGitStatusTool, legacyGitStatus, routeLegacyGitStatus } from "../src/runtime/chatGitStatus.js";
import { existsSync, readFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatWorkCycle } from "../src/runtime/chatWorkCycle.js";
import { CODE_SEARCH, chatCodeReadRoot, chatCodeReadTools, chatCodeSearchTool, codeSearchArgs, legacyCodeSearch, routeLegacyCodeSearch, type Search } from "../src/runtime/chatCodeSearch.js";

const root = "/srv/Проекты/New-Todoist-live/server";
const command = (suffix: string) => `cd ${root} 2>/dev/null && rg -n "budget|Budget" src --type ts${suffix} | head -40`;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, {recursive:true,force:true}); });

describe("Поиск по коду без произвольного bash", () => {
  it("узнаёт обе формы из журнала, сохраняя шаблон и вид выдачи", () => {
    expect(legacyCodeSearch(command(""), root)).toEqual({pattern:"budget|Budget",scope:"src",typescript_only:true,files_only:false,limit:40});
    expect(legacyCodeSearch(command(" -l"), root)?.files_only).toBe(true);
  });

  it.each([
    command("") + " ; echo extra",
    command("").replace("budget|Budget", "$NAME"),
    command("").replace("budget|Budget", "\\x41"),
    command("").replace(" src ", " ../../ "),
    command("").replace(" src ", " src/subdir "),
    command("").replace(root, "/different/server"),
    command("").replace("--type ts", "--follow"),
    command("").replace("head -40", "head -99"),
  ])("не переводит неподдерживаемую форму: %s", cmd => {
    expect(legacyCodeSearch(cmd, root)).toBeNull();
  });

  it("до плана исполняет старую форму как поиск и не разрешает исходный bash", async () => {
    const cycle = new ChatWorkCycle(() => ({item:"", revision:0, waiting:false, blocked:false}));
    const original = vi.fn(async () => ({content:[]}));
    const search = vi.fn(async () => ({content:[{type:"text",text:"match"}]}));
    const bash = cycle.wrap({name:"bash",description:"",parameters:{},execute:original});
    const tool = cycle.wrap({...chatCodeSearchTool(), execute:search});
    const wrapped = routeLegacyCodeSearch(bash, tool, root);
    await expect(wrapped.execute("1", {command:command("")})).resolves.toMatchObject({content:[{text:"match"}]});
    expect(search).toHaveBeenCalledTimes(1);
    expect(original).not.toHaveBeenCalled();
    original.mockRejectedValueOnce(new Error("executor policy denied"));
    await expect(wrapped.execute("2", {command:"touch marker"})).rejects.toThrow("executor policy denied");
    expect(original).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("передаёт аргументы фиксированному файлу без интерпретации оболочкой", async () => {
    const dir = mkdtempSync(join(tmpdir(),"code-search-")); dirs.push(dir);
    mkdirSync(join(dir,"src"));
    const script = join(dir,"search.sh");
    writeFileSync(script, "printf '%s\\n' \"$@\"\n");
    const pattern = "one|two $HOME";
    const tool = chatCodeSearchTool(dir, script);
    const cycle = new ChatWorkCycle(() => ({item:"", revision:0, waiting:false, blocked:false}));
    const result = await cycle.wrap(tool).execute("3", {pattern,scope:"src",limit:7});
    expect(result.details.searchedWith).toBe(CODE_SEARCH);
    expect(result.content[0].text.split("\n")).toEqual([pattern,join(dir,"src"),"-n","7"]);
  });

  it("помечает только содержимое совпавших строк, а не заголовок или имена файлов", async () => {
    const dir = mkdtempSync(join(tmpdir(),"code-search-")); dirs.push(dir);
    mkdirSync(join(dir,"src"));
    const script = join(dir,"search.sh");
    const tool = chatCodeSearchTool(dir,script);
    writeFileSync(script, 'printf "notice\n%s/example.ts:2:const value = 0\n" "$2"\n');
    expect((await tool.execute("1",{pattern:"value",scope:"src"})).details.sourceMatches).toBe(true);
    expect((await tool.execute("2",{pattern:"value",scope:"src",files_only:true})).details.sourceMatches).toBe(false);
    writeFileSync(script, 'printf "header\n--- всего совпадений: 0\n"\n');
    expect((await tool.execute("3",{pattern:"nothing",scope:"src"})).details.sourceMatches).toBe(false);
  });

  it("не принимает произвольный путь, флаг вместо шаблона и ссылку за пределы", () => {
    const dir = mkdtempSync(join(tmpdir(),"code-search-")); dirs.push(dir);
    mkdirSync(join(dir,"elsewhere")); symlinkSync(join(dir,"elsewhere"),join(dir,"src"));
    for (const search of [
      {scope:"src",pattern:"match"},
      {scope:"../elsewhere",pattern:"match"},
      {scope:"test",pattern:"--files"},
      {scope:"test",pattern:"ok",limit:200},
    ]) expect(() => codeSearchArgs(search as Search,dir)).toThrow();
  });
});

describe("Статус Git в рабочем чате", () => {
  const paths = ["src/lib/serverSettingsRegistry.ts", "src/routes/chats.ts"];
  const statusCommand = `cd ${root} && /usr/bin/git --no-pager status --porcelain -- ${paths.join(" ")}`;
  const journalCommand = statusCommand + `; echo "STATUS_LINES_ABOVE"; /usr/bin/git --no-pager diff --stat -- ${paths.join(" ")}; echo "DIFF_DONE"`;

  it("узнаёт точную составную команду из журнала без запуска оболочки", async () => {
    expect(legacyGitStatus({command:journalCommand,background:false,action:null,job_id:null}, root)).toEqual({paths,diff_stat:true});
    const cycle = new ChatWorkCycle(() => ({item:"a", revision:1, waiting:false, blocked:false}));
    const original = vi.fn(async () => ({content:[]}));
    const status = vi.fn(async () => ({content:[{type:"text",text:"Git status: без изменений"}],details:{gitStatus:true}}));
    const wrapped = routeLegacyGitStatus(cycle.wrap({name:"bash",description:"",parameters:{},execute:original}),
      cycle.wrap({...chatGitStatusTool(root),execute:status}),root);
    await cycle.run("read", {path:paths[0]}, async () => ({content:[{type:"text",text:"const value = 0"}]}));
    await wrapped.execute("1",{command:journalCommand});
    expect(status).toHaveBeenCalledOnce();
    expect(original).not.toHaveBeenCalled();
    await expect(cycle.run("taskflow_work_item_submit", {item_id:"a",verification:"Прочитан исходник, файлы не менялись"}, async () => "ok")).resolves.toBe("ok");
  });

  it.each([
    {command:statusCommand + " ; touch marker"},
    {command:statusCommand + " | cat"},
    {command:statusCommand.replace("src/lib/serverSettingsRegistry.ts","src/../../secret")},
    {command:statusCommand.replace("src/lib/serverSettingsRegistry.ts","src/.git/config")},
    {command:journalCommand.replace("diff --stat -- src/lib/", "diff --stat -- src/other/")},
    {command:statusCommand.replace(root,"/tmp/unrelated")},
    {command:statusCommand,background:true},
    {command:statusCommand,action:"stop"},
  ])("не обходит Bash-защиту: %j", args => {
    expect(legacyGitStatus(args,root)).toBeNull();
  });

  it("читает реальные изменения ровно в запрошенном файле, не меняет индекс и не запускает fsmonitor", async () => {
    const repo = mkdtempSync(join(tmpdir(),"git-status-")); dirs.push(repo);
    const server = join(repo,"server");
    mkdirSync(join(server,"src"),{recursive:true});
    const git = (...args: string[]) => execFileSync("/usr/bin/git",args,{cwd:repo,stdio:"pipe"});
    const target = join(server,"src","seen.ts");
    const ignored = join(server,"src","other.ts");
    git("init","-q");
    writeFileSync(target,"before\n");
    writeFileSync(ignored,"before\n");
    git("add", "server");
    git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
    const marker = join(repo,"hook-ran");
    const monitor = join(repo,"monitor");
    writeFileSync(monitor,`#!/bin/sh\ntouch '${marker}'\n`,{mode:0o700});
    git("config","core.fsmonitor",monitor);
    writeFileSync(target,"changed\n");
    writeFileSync(ignored,"other change\n");
    const index = readFileSync(join(repo,".git","index"));
    const tool = chatGitStatusTool(server);
    const result = await tool.execute("1",{paths:["src/seen.ts"],diff_stat:true});
    expect(result.content[0].text).toContain("seen.ts");
    expect(result.content[0].text).toContain("1 file changed");
    expect(result.content[0].text).not.toContain("other.ts");
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(repo,".git","index"))).toEqual(index);
    git("-c","core.fsmonitor=false","config","filter.fixture.clean",monitor);
    await expect(tool.execute("3",{paths:["src/seen.ts"]})).rejects.toThrow("внешние фильтры");
    expect(existsSync(marker)).toBe(false);
    await expect(tool.execute("2",{paths:["src/../../.git/config"]})).rejects.toThrow("относительных путей");
  });
});

describe("Единый выбор инструментов поиска и Git для рабочих чатов ролей", () => {
  const cycle = new ChatWorkCycle(() => ({item:"",revision:0,waiting:false,blocked:false}));
  const defaultRoot = "/srv/TaskFlow/server";
  const names = (opts: Parameters<typeof chatCodeReadTools>[2], guard: ChatWorkCycle | undefined = cycle) =>
    chatCodeReadTools([],guard,opts,defaultRoot).map(t => t.name);

  it("предоставляет один набор без выбора имени роли и сохраняет границу общих тредов", () => {
    expect(names({privateRoom:true})).toEqual(["taskflow_code_search","taskflow_git_status"]);
    expect(names({privateRoom:false})).toEqual([]);
    expect(chatCodeReadTools([],undefined,{privateRoom:true},defaultRoot)).toEqual([]);
  });

  it("не читает живой сервер вместо недоступной, сторонней или вложенной папки", () => {
    expect(names({privateRoom:true,workspaceUnavailable:true})).toEqual([]);
    expect(names({privateRoom:true,workspace:{name:"OtherProject",cwd:"/srv/OtherProject",branch:null}})).toEqual([]);
    expect(names({privateRoom:true,workspace:{name:"TaskFlow/server/src",cwd:"/srv/worktree/server/src",branch:"roles/chat-1"}})).toEqual([]);
  });

  it("читает выбранную рабочую копию, не живой сервер; ссылка за пределы не подходит", () => {
    const dir = mkdtempSync(join(tmpdir(),"code-workspace-")); dirs.push(dir);
    const copy = join(dir,"copy");
    mkdirSync(join(copy,"server","src"),{recursive:true});
    const bound = {name:"TaskFlow",cwd:copy,branch:"roles/chat-1"};
    expect(chatCodeReadRoot({privateRoom:true,workspace:bound},defaultRoot)).toBe(join(copy,"server"));
    expect(chatCodeReadRoot({privateRoom:true,workspace:{...bound,name:"TaskFlow/server",cwd:join(copy,"server")}},defaultRoot)).toBe(join(copy,"server"));
    mkdirSync(join(dir,"other"));
    symlinkSync(join(copy,"server"),join(dir,"other","server"));
    expect(chatCodeReadRoot({privateRoom:true,workspace:{...bound,cwd:join(dir,"other")}},defaultRoot)).toBeNull();
  });
});

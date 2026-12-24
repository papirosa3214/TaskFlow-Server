import { expect, it, vi } from "vitest";
import { assistantGitHubTool } from "../src/runtime/assistantGitHub.js";

it("calls GitHub for accessible repositories without shell syntax",async()=>{
  const send=vi.fn(async()=>JSON.stringify({name:"Repo"}));
  const github=assistantGitHubTool(send);
  await github.execute("1",{method:"GET",endpoint:"repos/OtherOwner/Repo/pulls?state=open"});
  expect(send).toHaveBeenCalledWith("GET","repos/OtherOwner/Repo/pulls?state=open",undefined,undefined);
  await github.execute("2",{method:"POST",endpoint:"repos/OtherOwner/Repo/issues",body:{title:"Fix"}});
  expect(send).toHaveBeenLastCalledWith("POST","repos/OtherOwner/Repo/issues",{title:"Fix"},undefined);
});

it("keeps repository protection and rejects addresses outside GitHub",async()=>{
  const send=vi.fn();
  const github=assistantGitHubTool(send);
  for(const args of [
    {method:"GET",endpoint:"https://example.net/repos/a/b"},
    {method:"GET",endpoint:"repos/a/b/%2e%2e/issues"},
    {method:"POST",endpoint:"repos/papirosa3214/New-Todoist/pulls",body:{}},
    {method:"PATCH",endpoint:"repos/a/b/git/refs/heads/main",body:{force:true}},
    {method:"DELETE",endpoint:"repos/a/b"},
  ]) await expect(github.execute("x",args)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

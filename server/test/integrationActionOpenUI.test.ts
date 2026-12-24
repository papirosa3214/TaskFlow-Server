import {expect,it} from "vitest";
import {compileOpenUI} from "../src/lib/openUI.js";
it("compiles the generic action reference without granting model-defined fields/buttons/URLs",()=>{
 expect(compileOpenUI('root = ActionForm({action_id:"server-action"})')).toEqual({widgets:[{type:"action_form",action_id:"server-action"}],errors:[]});
 for(const field of ['url','fields','operations','account_id','draft_id'])expect(compileOpenUI(`root = ActionForm({action_id:"a",${field}:"forged"})`).widgets).toEqual([]);
});
it("does not render a partial action form",()=>{expect(compileOpenUI('root = ActionForm({action_id:').widgets).toEqual([]);});

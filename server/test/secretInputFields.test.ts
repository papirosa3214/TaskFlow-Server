import {expect,it} from "vitest";
import {secretFields,validSecretValues,type SecretSink} from "../src/lib/secretInputStore.js";
const sink:SecretSink={kind:"fields",fields:[
 {id:"key",label:"API key",sink:{kind:"broker_secret",secret_id:"key",name:"Key",origin:"example.com"}},
 {id:"token",label:"Token",sink:{kind:"broker_secret",secret_id:"token",name:"Token",origin:"example.com"}},
]};
it("projects field metadata without destinations or values",()=>{
 expect(secretFields(sink,"Title")).toEqual([{id:"key",label:"API key",kind:"password"},{id:"token",label:"Token",kind:"password"}]);
});
it("rejects missing, extra and non-string values",()=>{
 expect(validSecretValues(sink,{key:"a",token:"b"})).toBe(true);
 expect(validSecretValues(sink,{key:"a"})).toBe(false);
 expect(validSecretValues(sink,{key:"a",token:"b",extra:"c"})).toBe(false);
 expect(validSecretValues(sink,{key:"a",token:12})).toBe(false);
 expect(validSecretValues(sink,{key:"",token:"b"})).toBe(false);
});
it("keeps single-field submission compatible",()=>{
 expect(validSecretValues({kind:"bitwarden_unlock"},{value:"password"})).toBe(true);
});

/** Compatibility for persisted calls and unchanged agent instructions; never advertised as extra tools. */
const aliases:Readonly<Record<string,string>>={
  taskflow_call_role:"taskflow_delegate",
  taskflow_call_role_steer:"taskflow_delegate_steer",
};
export const canonicalToolName=(name:string):string=>aliases[name]??name;

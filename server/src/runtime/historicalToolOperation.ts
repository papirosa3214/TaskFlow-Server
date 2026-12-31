/** Read-only identity mapping for existing history and request receipts. Never normalizes incoming calls. */
const historicalOperations:Readonly<Record<string,string>>={
  taskflow_call_role:"taskflow_delegate",
  taskflow_call_role_steer:"taskflow_delegate_steer",
  taskflow_t3_delegate:"taskflow_delegate",
};
export const historicalToolOperation=(name:string):string=>historicalOperations[name]??name;

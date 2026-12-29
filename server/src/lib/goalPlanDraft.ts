// Legacy persisted goal-question payloads can still be displayed and answered.
// New goals never ask a separate model to draft a plan.
export const GOAL_FIELDS = ["outcome","scope","verification"] as const;
export type GoalField = typeof GOAL_FIELDS[number];
export const GOAL_LABELS:Record<GoalField,string> = {outcome:"Результат",scope:"Объект",verification:"Проверка"};
export type GoalFields = Record<GoalField,string|null>;
export type GoalDraft = {fields:GoalFields;steps:string[];research:string|null};

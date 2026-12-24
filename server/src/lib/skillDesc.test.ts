import { describe, expect, it } from "vitest";
import { skillsByDescription } from "./skillTriggers.js";

const skills = [
  { name: "systematic-debugging", description: "Применять: любой баг, падающий тест, неожиданное поведение — до предложения фикса." },
  { name: "brainstorming", description: "Применять: перед любой творческой работой — новая возможность, поведение, компонент, план." },
  { name: "install-on-iphone", description: "Применять: поставить TaskFlow на iPhone владельца." },
  { name: "finishing-a-development-branch", description: "Применять: реализация готова, нужно решить, как сливать ветку." },
  { name: "script-instead-of-hands", description: "Применять: чтение данных, база, логи, списки файлов, выгрузки — скриптом, а не одиночными командами." },
  { name: "writing-plans", description: "Применять: расписать пошагово план, этапы и чек-лист." },
  { name: "grounded-citations", description: "Применять: утверждение факта требует ссылки на источник." },
];

describe("навыки по описанию хода", () => {
  it("баг и падающий тест поднимают отладку", () => {
    expect(skillsByDescription("secretary", "тесты падают, ошибка в ходе, ничего не работает", skills)).toContain("systematic-debugging");
    expect(skillsByDescription("secretary", "почему все криво, разберись, диагностика", skills)).toContain("systematic-debugging");
  });
  it("новая возможность поднимает brainstorming", () => {
    expect(skillsByDescription("secretary", "нужна новая возможность, компонент", skills)).toContain("brainstorming");
  });
  it("один общий служебный термин навык не поднимает", () => {
    expect(skillsByDescription("secretary", "применять работу", skills)).toEqual([]);
  });

  it("синонимы поднимают навык по живой речи владельца", () => {
    expect(skillsByDescription("secretary", "поставь сборку на айфон", skills)).toContain("install-on-iphone");
    expect(skillsByDescription("secretary", "слить ветку", skills)).toContain("finishing-a-development-branch");
    expect(skillsByDescription("secretary", "дохуя вызовов баша", skills)).toContain("script-instead-of-hands");
    expect(skillsByDescription("secretary", "составь пошаговый план работ", skills)).toContain("writing-plans");
    expect(skillsByDescription("secretary", "дай ссылку на источник факта", skills)).toContain("grounded-citations");
  });
  it("болтовня навыков не поднимает", () => {
    expect(skillsByDescription("secretary", "привет, как дела", skills)).toEqual([]);
  });
});

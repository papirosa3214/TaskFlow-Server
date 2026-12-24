import {describe,it,expect} from "vitest";
import {isBareLocalEventRequest,isBarePlaceRanking,isScopedRankRecommendation} from "../src/lib/chatGeoClarification.js";

describe("geography qualification of whole-message rankings",()=>{
  it.each(["Покажи мне топ-10 пляжей", "Найди топ 10 лучших отелей.", "10 лучших достопримечательностей", "назови топ–5 ресторанов, пожалуйста"])("asks for %s",value=>expect(isBarePlaceRanking(value)).toBe(true));
  it.each(["Покажи топ-10 пляжей по всему миру","Покажи топ-10 пляжей в Испании","Топ-10 пляжей Кипра","10 лучших районов","Покажи задачи за неделю","Напиши, к примеру, «топ-10 пляжей»","топ-10 пляжей или топ-10 мест в Испании"])("leaves %s untouched",value=>expect(isBarePlaceRanking(value)).toBe(false));
});


describe("local event geography",()=>{
  it.each(["Скажи, какие новогодние мероприятия ожидаются на праздники","Подскажи, какие концерты будут на Новый год?","Куда сходить на праздниках?", "Покажи афишу на выходные"])("asks for %s",value=>expect(isBareLocalEventRequest(value)).toBe(true));
  it.each(["Какие новогодние мероприятия ожидаются на праздники в Пскове","Куда сходить в Санкт-Петербурге на праздниках?","Какие новогодние мероприятия будут онлайн","Что обычно делают на Новый год","Что будет на Новый год","Объясни что значит «афиша на выходные»","Покажи афишу на выходные в Москве","Покажи афишу на выходные и забронируй билет"])("does not intercept %s",value=>expect(isBareLocalEventRequest(value)).toBe(false));
});


describe("required input before search",()=>{
  it.each(["Куда сходить на ёлку с ребёнком?", "Подскажи, куда сводить детей на новогоднюю ёлку", "Где посмотреть ёлки на Новый год?", "Подбери новогодние мероприятия для детей на выходные"])("requires location for %s",value=>expect(isBareLocalEventRequest(value)).toBe(true));
  it.each(["Куда сходить на ёлку с ребёнком в Москве?", "Какие ёлки посмотреть онлайн?", "Куда сходить на ёлку с ребёнком и забронируй билет", "Покажи топ ёлок на НГ в России"])("does not mistake %s for a bare local query",value=>expect(isBareLocalEventRequest(value)).toBe(false));
  it.each(["Покажи топ елок на нг в России", "Покажи топ ёлок в России на Новый год", "Подбери топ-10 пляжей по всему миру", "10 лучших музеев в Москве"])("recognizes a scoped recommendation: %s",value=>expect(isScopedRankRecommendation(value)).toBe(true));
  it.each(["Покажи топ ёлок", "Покажи топ ёлок в Новый Год", "Покажи топ ёлок на YouTube", "Топ ёлок по высоте в России", "Покажи топ ёлок в России и забронируй билеты", "Быстро скажи, что значит «топ ёлок в России»"])("does not reinterpret %s",value=>expect(isScopedRankRecommendation(value)).toBe(false));
});

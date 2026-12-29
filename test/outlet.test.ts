import { expect, it } from "vitest";
import { headersOf, pairsOf } from "../src/outlet.js";

it("hands on every cookie an answer set, each as a header of its own", () => {
  const cookies = ["first=1; Path=/", "second=2; Expires=Wed, 01 Jan 2031 00:00:00 GMT"];
  const pairs = [{ name: "x-single", value: "one" }, ...cookies.map((value) => ({ name: "set-cookie", value }))];

  const headers = headersOf(pairs);

  expect(headers.getSetCookie()).toEqual(cookies);
  expect(pairsOf(headers)).toEqual(expect.arrayContaining(pairs));
});

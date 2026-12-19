import { test, expect } from "nsh/test";
import { cleanLinkUrl } from "./src/linkclean";

test("utm parameters are removed and real parameters stay in order", () => {
  expect(cleanLinkUrl("https://a.example/page?id=42&utm_source=newsletter&utm_medium=email")).toBe("https://a.example/page?id=42");
  expect(cleanLinkUrl("https://a.example/page?utm_campaign=spring&utm_content=hero&utm_term=shoes")).toBe("https://a.example/page");
  expect(cleanLinkUrl("https://a.example/page?utm_source=x")).toBe("https://a.example/page");
});

test("the utm prefix matches case-insensitively but does not overmatch", () => {
  expect(cleanLinkUrl("https://a.example/page?UTM_SOURCE=x&Utm_Medium=y")).toBe("https://a.example/page");
  // ordinary parameters that merely resemble the prefix family survive
  expect(cleanLinkUrl("https://a.example/page?utm=x&utms=y&my_utm_source=z&nutrition=w")).toBe("https://a.example/page?utm=x&utms=y&my_utm_source=z&nutrition=w");
});

test("the other prefix families are removed without overmatching", () => {
  const dropped = "https://a.example/page?pk_campaign=x&piwik_campaign=y&mtm_source=z&hsa_acc=1&stm_ads=2&itm_source=3";
  expect(cleanLinkUrl(dropped)).toBe("https://a.example/page");
  // the bare stems and lookalikes are real parameters and stay
  expect(cleanLinkUrl("https://a.example/page?pk=1&piwik=2&mtm=3&hsa=4&stm=5&itm=6")).toBe("https://a.example/page?pk=1&piwik=2&mtm=3&hsa=4&stm=5&itm=6");
});

test("global ad-click ids are removed case-insensitively", () => {
  expect(cleanLinkUrl("https://a.example/p?fbclid=1&gclid=2&dclid=3&msclkid=4&yclid=5")).toBe("https://a.example/p");
  expect(cleanLinkUrl("https://a.example/p?FBCLID=1&Fbclid=2&gClId=3")).toBe("https://a.example/p");
  expect(cleanLinkUrl("https://a.example/p?gbraid=1&wbraid=2&gad_source=3&gad_campaignid=4&twclid=5&ttclid=6")).toBe("https://a.example/p");
  expect(cleanLinkUrl("https://a.example/p?li_fat_id=1&epik=2&rdt_cid=3&scid=4&irclickid=5&srsltid=6")).toBe("https://a.example/p");
});

test("marketing and social share ids are removed", () => {
  expect(cleanLinkUrl("https://a.example/p?mc_cid=1&mc_eid=2&_hsenc=3&_hsmi=4&mkt_tok=5")).toBe("https://a.example/p");
  expect(cleanLinkUrl("https://a.example/p?__hssc=1&__hstc=2&__hsfp=3&hsctatracking=4&vero_id=5&vero_conv=6")).toBe("https://a.example/p");
  expect(cleanLinkUrl("https://a.example/p?igshid=1&igsh=2&_ga=3&_gl=4&ref_src=5&ref_url=6")).toBe("https://a.example/p");
  expect(cleanLinkUrl("https://a.example/p?trk=1&trkCampaign=2&TRKCAMPAIGN=3&sc_campaign=4")).toBe("https://a.example/p");
});

test("youtube share parameters drop only on the youtube host family", () => {
  expect(cleanLinkUrl("https://www.youtube.com/watch?v=abc123&si=xyz&pp=zzz&feature=share")).toBe("https://www.youtube.com/watch?v=abc123");
  expect(cleanLinkUrl("https://youtube.com/watch?v=abc123&si=xyz")).toBe("https://youtube.com/watch?v=abc123");
  expect(cleanLinkUrl("https://m.youtube.com/watch?v=abc123&si=xyz")).toBe("https://m.youtube.com/watch?v=abc123");
  expect(cleanLinkUrl("https://youtu.be/abc123?si=xyz&t=42")).toBe("https://youtu.be/abc123?t=42");
  // the same names are real parameters anywhere else
  expect(cleanLinkUrl("https://other.example/watch?v=abc123&si=xyz&feature=share&pp=1")).toBe("https://other.example/watch?v=abc123&si=xyz&feature=share&pp=1");
  // host suffix tricks are not the youtube family
  expect(cleanLinkUrl("https://notyoutube.com/watch?v=1&si=x")).toBe("https://notyoutube.com/watch?v=1&si=x");
});

test("twitter and x drop their single-letter share parameters only exact-case", () => {
  expect(cleanLinkUrl("https://x.com/user/status/123?s=20&t=abcd")).toBe("https://x.com/user/status/123");
  expect(cleanLinkUrl("https://twitter.com/user/status/123?s=20")).toBe("https://twitter.com/user/status/123");
  expect(cleanLinkUrl("https://mobile.x.com/user/status/123?t=abcd")).toBe("https://mobile.x.com/user/status/123");
  // uppercase lookalikes are not the shapes these sites emit, so they survive
  expect(cleanLinkUrl("https://x.com/user/status/123?S=20&T=abcd")).toBe("https://x.com/user/status/123?S=20&T=abcd");
  // single letters are ordinary parameters on every other site
  expect(cleanLinkUrl("https://search.example/?s=shoes&t=10")).toBe("https://search.example/?s=shoes&t=10");
});

test("amazon storefronts drop their per-host parameters at any depth", () => {
  const url = "https://www.amazon.co.jp/dp/B000000?pd_rd_r=a&pd_rd_w=b&pd_rd_wg=c&pf_rd_p=d&pf_rd_r=e&pd_rd_i=f&content-id=g&spLa=h&th=1&psc=1";
  expect(cleanLinkUrl(url)).toBe("https://www.amazon.co.jp/dp/B000000?th=1&psc=1");
  expect(cleanLinkUrl("https://amazon.com/dp/B000000?pd_rd_r=a")).toBe("https://amazon.com/dp/B000000");
  expect(cleanLinkUrl("https://smile.amazon.de/dp/B000000?pf_rd_p=a")).toBe("https://smile.amazon.de/dp/B000000");
  // neither a lookalike host nor another site loses same-named parameters
  expect(cleanLinkUrl("https://notamazon.com/dp?pd_rd_r=a")).toBe("https://notamazon.com/dp?pd_rd_r=a");
  expect(cleanLinkUrl("https://other.example/dp?pd_rd_r=a&spLa=b")).toBe("https://other.example/dp?pd_rd_r=a&spLa=b");
});

test("the remaining per-host families drop only their own shapes", () => {
  expect(cleanLinkUrl("https://www.instagram.com/p/abc/?img_index=1")).toBe("https://www.instagram.com/p/abc/");
  expect(cleanLinkUrl("https://other.example/p?img_index=1")).toBe("https://other.example/p?img_index=1");
  expect(cleanLinkUrl("https://www.linkedin.com/posts/x?trackingId=a&refId=b&lipi=c&midToken=d&midSig=e&eid=f")).toBe("https://www.linkedin.com/posts/x");
  expect(cleanLinkUrl("https://www.tiktok.com/@u/video/1?_r=1&_t=2&is_from_webapp=1&sender_device=pc&sender_web_id=9&is_copy_url=1")).toBe("https://www.tiktok.com/@u/video/1");
  expect(cleanLinkUrl("https://open.spotify.com/track/1?si=abc&context=def&nd=1")).toBe("https://open.spotify.com/track/1");
  expect(cleanLinkUrl("https://other.example/track?si=abc&context=def")).toBe("https://other.example/track?si=abc&context=def");
});

test("kept parameters preserve their exact original encoding", () => {
  expect(cleanLinkUrl("https://a.example/p?q=%E3%81%82&utm_source=x&r=a+b")).toBe("https://a.example/p?q=%E3%81%82&r=a+b");
  // lowercase percent escapes and encoded reserved characters survive unnormalized
  expect(cleanLinkUrl("https://a.example/p?q=%e3%81%82%7c%2F&utm_source=x")).toBe("https://a.example/p?q=%e3%81%82%7c%2F");
  // an encoded ampersand inside a value is not a parameter boundary
  expect(cleanLinkUrl("https://a.example/p?q=a%26b&utm_source=x")).toBe("https://a.example/p?q=a%26b");
});

test("percent-encoding in a parameter name cannot hide a tracker", () => {
  expect(cleanLinkUrl("https://a.example/p?utm%5Fsource=x")).toBe("https://a.example/p");
  expect(cleanLinkUrl("https://a.example/p?%66bclid=x&id=1")).toBe("https://a.example/p?id=1");
  // malformed escapes in a name match nothing and the part survives untouched
  expect(cleanLinkUrl("https://a.example/p?%zz=1&utm_source=x")).toBe("https://a.example/p?%zz=1");
});

test("the fragment survives untouched even when it looks trackable", () => {
  expect(cleanLinkUrl("https://a.example/p?utm_source=x#section")).toBe("https://a.example/p#section");
  expect(cleanLinkUrl("https://a.example/p?id=1&utm_source=x#utm_source=kept?a=b")).toBe("https://a.example/p?id=1#utm_source=kept?a=b");
  // a "?" inside the fragment is not a query
  expect(cleanLinkUrl("https://a.example/p#frag?ment=1")).toBe("https://a.example/p#frag?ment=1");
});

test("urls without a query or without tracking parameters pass through unchanged", () => {
  expect(cleanLinkUrl("https://a.example/plain/path")).toBe("https://a.example/plain/path");
  expect(cleanLinkUrl("https://a.example/p?")).toBe("https://a.example/p?");
  expect(cleanLinkUrl("https://a.example/p?id=42&sort=asc")).toBe("https://a.example/p?id=42&sort=asc");
  // structural noise is not a tracking parameter, so nothing is rewritten
  expect(cleanLinkUrl("https://a.example/p?&id=1")).toBe("https://a.example/p?&id=1");
});

test("non-web urls and non-urls pass through unchanged", () => {
  expect(cleanLinkUrl("mailto:a@b.c?utm_source=x")).toBe("mailto:a@b.c?utm_source=x");
  expect(cleanLinkUrl("ftp://a.example/f?utm_source=x")).toBe("ftp://a.example/f?utm_source=x");
  expect(cleanLinkUrl("javascript:alert(1)")).toBe("javascript:alert(1)");
  expect(cleanLinkUrl("not a url")).toBe("not a url");
  expect(cleanLinkUrl("")).toBe("");
  expect(cleanLinkUrl("/relative/path?utm_source=x")).toBe("/relative/path?utm_source=x");
});

test("repeated tracking parameters all drop while kept repetitions survive", () => {
  expect(cleanLinkUrl("https://a.example/p?utm_source=x&id=1&utm_source=y&id=2")).toBe("https://a.example/p?id=1&id=2");
});

test("a query that is only trackers disappears entirely, taking the question mark with it", () => {
  expect(cleanLinkUrl("https://a.example/p?utm_source=x&fbclid=y")).toBe("https://a.example/p");
  expect(cleanLinkUrl("https://a.example/p?utm_source=x#frag")).toBe("https://a.example/p#frag");
});

test("valueless and empty parameters are handled like ordinary parameters", () => {
  expect(cleanLinkUrl("https://a.example/p?utm_source&keep")).toBe("https://a.example/p?keep");
  expect(cleanLinkUrl("https://a.example/p?flag&utm_medium=x&b=2")).toBe("https://a.example/p?flag&b=2");
});

test("the original text of the url outside the query is never normalized", () => {
  // upper-case scheme and host survive because the rebuild is textual
  expect(cleanLinkUrl("HTTPS://WWW.YouTube.COM/watch?v=1&si=x")).toBe("HTTPS://WWW.YouTube.COM/watch?v=1");
  // userinfo, ports and unusual-but-parseable paths pass through as written
  expect(cleanLinkUrl("https://user@a.example:8443/p/../q?utm_source=x&ok=1")).toBe("https://user@a.example:8443/p/../q?ok=1");
});

test("cleaning never throws on hostile input", () => {
  for (const raw of ["?", "#", "http://", "https://?", "%", "https://a.example/p?%", "https://a.example/p?=%"]) {
    expect(typeof cleanLinkUrl(raw)).toBe("string");
  }
  expect(cleanLinkUrl("https://a.example/p?%")).toBe("https://a.example/p?%");
});

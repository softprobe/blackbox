import {expect,it} from "vitest";
import type {SpanDetail} from "./api";
import {outboundHttp, verificationGoal, validRoute} from "./variation";
const span={span_kind:"CLIENT", attributes:{"http.method":"POST","url.full":"https://private/user/secret","http.request.header.cookie":"private","url.path":"/user/secret","http.route":"/user/{id}"}} as unknown as SpanDetail;
it("selects an outbound request without copying a URL or recorded payload",()=>{
 expect(outboundHttp(span)).toEqual({method:"POST",route:"/user/{id}"});
 expect(outboundHttp({...span,span_kind:"server"})).toBeUndefined();
 expect(outboundHttp({...span,attributes:{...span.attributes,"http.route":"/?token=private"}})?.route).toBe("");
 expect(validRoute("/orders/1234")).toBe(false);
 expect(verificationGoal("POST","/user/{id}",true,"Allow retry")).toContain("read timeout");
 expect(verificationGoal("POST","/user/{id}",false,"Allow retry")).toContain("HTTP 503");
});

import { describe, expect, it } from "vitest";
import {
  isMemberWorkspaceOf,
  memberWorkspaceId,
  parseWorkspaceId,
  workspaceProjectId,
  workspaceUserId,
} from "./member-workspace.js";

describe("member workspace ids", () => {
  it("round-trips a project and a member", () => {
    const id = memberWorkspaceId("proj_1-A", "user-9_Z");
    expect(id).toBe("proj_1-A.user-9_Z");
    expect(parseWorkspaceId(id)).toEqual({ projectId: "proj_1-A", userId: "user-9_Z" });
    expect(workspaceProjectId(id)).toBe("proj_1-A");
    expect(workspaceUserId(id)).toBe("user-9_Z");
  });

  it("treats a bare project id as the whole project", () => {
    expect(parseWorkspaceId("proj_1")).toEqual({ projectId: "proj_1", userId: null });
    expect(workspaceProjectId("proj_1")).toBe("proj_1");
    expect(workspaceUserId("proj_1")).toBeNull();
  });

  it("recognizes which project a draft belongs to", () => {
    expect(isMemberWorkspaceOf("p1.u1", "p1")).toBe(true);
    expect(isMemberWorkspaceOf("p1", "p1")).toBe(false);
    expect(isMemberWorkspaceOf("p10.u1", "p1")).toBe(false);
  });

  it.each([
    ["..", "u1"],
    ["p1", "../u1"],
    ["p/1", "u1"],
    ["p1", "u.1"],
    ["", "u1"],
    ["p1", ""],
  ])("refuses to build an id from %j and %j", (projectId, userId) => {
    expect(() => memberWorkspaceId(projectId, userId)).toThrow();
  });

  it.each(["", ".", "p1.", ".u1", "p1.u1.extra", "../p1", "p1/x.u1", "p 1.u1"])(
    "refuses to parse %j",
    (workspaceId) => {
      expect(() => parseWorkspaceId(workspaceId)).toThrow();
    },
  );
});

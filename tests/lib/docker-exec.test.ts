import { describe, it, expect } from "vitest";
import {
  isDockerUnavailableError,
  dockerUnavailableJson,
} from "@/lib/docker-exec";

/**
 * The docker-unavailable classifier + 503 helper back the F3 split (#100)
 * degradation: the web plane holds no Docker socket, so every docker-backed
 * route must return the same structured 503 as /api/containers instead of a
 * raw 500.
 */

describe("isDockerUnavailableError", () => {
  it("classifies a missing docker CLI (ENOENT) as unavailable", () => {
    const err = Object.assign(new Error("spawn docker ENOENT"), {
      code: "ENOENT",
    });
    expect(isDockerUnavailableError(err)).toBe(true);
  });

  it("classifies the missing-socket daemon error (message) as unavailable", () => {
    expect(
      isDockerUnavailableError(
        new Error(
          "Command failed: docker ps\nCannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
        ),
      ),
    ).toBe(true);
  });

  it("classifies the daemon error carried on stderr as unavailable", () => {
    const err = Object.assign(new Error("Command failed: docker inspect x"), {
      code: 1,
      stderr:
        "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
    });
    expect(isDockerUnavailableError(err)).toBe(true);
  });

  it("classifies the daemon error carried on a Buffer stderr as unavailable", () => {
    // execFile surfaces stderr as a Buffer unless an encoding is set, so the
    // classifier must coerce it before matching.
    const err = Object.assign(new Error("Command failed: docker inspect x"), {
      code: 1,
      stderr: Buffer.from(
        "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
      ),
    });
    expect(isDockerUnavailableError(err)).toBe(true);
  });

  // Docker 29 words the same failure differently (#552). The full message of
  // client 29.10.2 without a socket.
  const DOCKER_29 =
    "failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory";

  it.each([
    ["message", new Error(`Command failed: docker ps\n${DOCKER_29}`)],
    ["stderr string", { code: 1, stderr: DOCKER_29 }],
    ["stderr Buffer", { code: 1, stderr: Buffer.from(DOCKER_29) }],
  ])("classifies the Docker 29 wording as unavailable (%s)", (_, err) => {
    expect(isDockerUnavailableError(err)).toBe(true);
  });

  it("does NOT classify a missing image as unavailable", () => {
    const err = Object.assign(new Error("Command failed: docker inspect x"), {
      code: 1,
      stderr: "Error response from daemon: No such image: x:latest",
    });
    expect(isDockerUnavailableError(err)).toBe(false);
  });

  it("classifies a socket permission error as unavailable", () => {
    expect(
      isDockerUnavailableError(
        new Error(
          "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock",
        ),
      ),
    ).toBe(true);
  });

  it("does NOT classify an ordinary docker command failure", () => {
    const err = Object.assign(new Error("Command failed: docker rm -f x"), {
      code: 1,
      stderr: "Error response from daemon: No such container: x",
    });
    expect(isDockerUnavailableError(err)).toBe(false);
  });

  it("tolerates non-Error values", () => {
    expect(isDockerUnavailableError("boom")).toBe(false);
    expect(isDockerUnavailableError(undefined)).toBe(false);
  });
});

describe("dockerUnavailableJson", () => {
  it("returns the /api/containers-shaped 503", async () => {
    const res = dockerUnavailableJson(new Error("daemon down"));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({
      error: "Docker daemon not available",
      details: "daemon down",
      hint: "Make sure Docker is running and the socket is accessible.",
    });
  });
});

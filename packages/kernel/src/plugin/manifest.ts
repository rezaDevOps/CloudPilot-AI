import type { SemVer } from '@cloudpilot/shared';
import type { PluginId } from '@cloudpilot/types';

import type { PortToken } from '../ports/token.js';

export interface PluginAuthor {
  readonly name: string;
  readonly email?: string;
  readonly url?: string;
}

/**
 * A declaration of what a plugin needs to *do*.
 *
 * Capability-based security: the host denies any action a plugin did not
 * declare, so a compromised or careless plugin cannot reach beyond its stated
 * intent. `reason` exists so a permission diff is reviewable — a new line in
 * this list is a security review trigger, and "why" is the question a reviewer
 * always asks.
 *
 * The same list is the source for generated least-privilege IAM, which keeps
 * Terraform policy and application behaviour from drifting apart.
 */
export interface Permission {
  /** Namespaced verb: `aws:ce:GetCostAndUsage`, `storage:write`, `llm:invoke`. */
  readonly action: string;
  /** Optional scope. Absent means "any resource this plugin can address". */
  readonly resource?: string;
  readonly reason: string;
}

export type CapabilityKind = 'agent' | 'operation' | 'report' | 'insight';

/**
 * A declaration of what a plugin *offers*.
 *
 * Not a duplicate of `operations`: an operation is a concrete callable unit,
 * whereas a capability is the advertised feature — readable by a human, a UI or
 * an LLM — that may span several operations. This is what the Chat page and a
 * future routing agent enumerate to answer "what can this platform do?".
 */
export interface Capability {
  readonly id: string;
  readonly kind: CapabilityKind;
  readonly summary: string;
}

export type TransportKind = 'rest' | 'mcp' | 'cli' | 'graphql';

/**
 * Static plugin identity, validated before any plugin code executes.
 *
 * Keeping this separate from the executable `PluginDefinition` means a manifest
 * can be read, diffed and policy-checked in CI without loading — or trusting —
 * the plugin's code.
 */
export interface PluginManifest {
  /** Globally unique and immutable. Namespaces storage, config, metrics and events. */
  readonly id: PluginId;
  readonly name: string;
  readonly version: SemVer;
  readonly description: string;
  readonly author: PluginAuthor;
  /** SPDX identifier, e.g. `Apache-2.0`. */
  readonly license: string;

  /**
   * Minimum platform version this plugin runs against.
   *
   * Checked before `onLoad`, so an incompatible plugin is refused with a clear
   * message instead of failing later on a missing method.
   */
  readonly minimumPlatformVersion: SemVer;

  /** Unbound → refuse to load. */
  readonly requiredPorts: readonly PortToken<unknown>[];
  /** Unbound → load and degrade; `ctx.optional(token)` returns undefined. */
  readonly optionalPorts: readonly PortToken<unknown>[];

  readonly permissions: readonly Permission[];
  readonly capabilities: readonly Capability[];
  /** Transports this plugin's operations may use. An operation exceeding this fails validation. */
  readonly transports: readonly TransportKind[];
}

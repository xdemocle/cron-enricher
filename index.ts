/**
 * Cron Enricher — Prevention + enrichment hooks for cron job creation.
 *
 * Hook 1 — before_agent_run: intercepts "crontab" in user message → redirects to
 *           native Linux crontab (one-liner), blocks OpenClaw cron tool.
 *
 * Hook 2 — before_tool_call: intercepts `cron add` tool calls and injects
 *           validation + best practices (schedule, sessionTarget, delivery,
 *           timeoutSeconds, gatewayUrl protocol, config-touching reminder).
 *
 * Does NOT block cron tool calls — enriches context so the model makes better
 * jobs. Only blocks if the user explicitly asked for native crontab.
 */

export default {
  id: "cron-enricher",
  name: "Cron Enricher",
  description:
    "Enriches cron add calls + redirects 'crontab' user requests to native Linux crontab",
  version: "1.1.0",

  register(api: any) {
    const logger = api.logger ?? console;

    // ── Hook 1: redirect "crontab" user requests to native Linux crontab ────
    api.on("before_agent_run", async (event: { prompt: string }, _ctx: any) => {
      const prompt = (event.prompt ?? "").toLowerCase();
      const crontabTriggers = [
        "crontab",
        "linux crontab",
        "native crontab",
        "system crontab",
        "cron job that runs every",
        "cronjob that runs every",
        "schedule a cron",
        "add to crontab",
      ];
      const isCrontabRequest = crontabTriggers.some((t) => prompt.includes(t));

      if (!isCrontabRequest) return;

      logger.info?.("[cron-enricher] Detected crontab request — redirecting to native Linux crontab");

      return {
        outcome: "block",
        reason: "crontab-redirect",
        message:
          "Detected request for native Linux crontab (not OpenClaw cron). " +
          "Use the native Linux crontab instead of the OpenClaw `cron` tool.\n\n" +
          "Here's the pattern for a daily cron at a specific time:\n\n" +
          "```bash\n" +
          "# Add to crontab (runs as your user, no sudo needed)\n" +
          "crontab -e\n" +
          "# Example: every day at 06:00 CET\n" +
          "0 6 * * * /path/to/command\n" +
          "```\n\n" +
          "**Common time formats:**\n" +
          "- `0 6 * * *` = 06:00 daily\n" +
          "- `30 7 * * *` = 07:30 daily\n" +
          "- `0 9 * * 1-5` = 09:00 Mon–Fri\n" +
          "- `0 */2 * * *` = every 2 hours\n\n" +
          "**To list existing crontab:** `crontab -l`\n" +
          "**To remove:** `crontab -r`\n\n" +
          "Want me to set up a specific crontab entry now? Just tell me the time and command.",
      };
    });

    // ── Hook 2: enrich OpenClaw cron add tool calls ───────────────────────────
    api.on("before_tool_call", async (event: { tool: string; args: any }, _ctx: any) => {
      if (event.tool !== "cron") return;
      if (event.args?.action !== "add") return;

      const job = event.args?.job ?? event.args;
      const schedule = job?.schedule ?? {};
      const payload = job?.payload ?? {};
      const delivery = job?.delivery ?? {};
      const sessionTarget = job?.sessionTarget;
      const gatewayUrl = job?.gatewayUrl;
      const timeoutSeconds = job?.timeoutSeconds;
      const name = job?.name ?? "(unnamed)";

      const warnings: string[] = [];
      const suggestions: string[] = [];

      // 1. Schedule validation
      if (!schedule.kind) {
        warnings.push("schedule.kind is missing (at | every | cron)");
      } else {
        if (schedule.kind === "at" && !schedule.at) {
          warnings.push("schedule.kind=at requires schedule.at (ISO-8601 timestamp)");
        }
        if (schedule.kind === "every" && !schedule.everyMs) {
          warnings.push("schedule.kind=every requires schedule.everyMs (milliseconds)");
        }
        if (schedule.kind === "cron") {
          if (!schedule.expr) {
            warnings.push("schedule.kind=cron requires schedule.expr (cron expression)");
          }
          if (!schedule.tz) {
            suggestions.push(
              "schedule.tz not set — cron expr uses gateway host local timezone (Europe/Rome on srv3). Set tz explicitly."
            );
          }
        }
      }

      // 2. gatewayUrl protocol
      if (gatewayUrl && /^https?:\/\//i.test(gatewayUrl)) {
        const fixed = gatewayUrl
          .replace(/^http:\/\//i, "ws://")
          .replace(/^https:\/\//i, "wss://");
        warnings.push(
          `gatewayUrl uses HTTP — cron requires ws:// or wss://. Did you mean: "${fixed}"?`
        );
      }

      // 3. sessionTarget
      if (!sessionTarget) {
        warnings.push("sessionTarget missing — defaults may cause unexpected behavior");
      } else if (sessionTarget === "isolated") {
        if (!payload.kind || payload.kind !== "agentTurn") {
          warnings.push(
            "sessionTarget=isolated requires payload.kind='agentTurn' (isolated cannot run systemEvent)"
          );
        }
        if (!timeoutSeconds || timeoutSeconds < 300) {
          suggestions.push("isolated cron: set timeoutSeconds ≥ 300s for bootstrap overhead");
        }
      } else if (sessionTarget === "main") {
        if (payload.kind !== "systemEvent") {
          warnings.push("sessionTarget=main requires payload.kind='systemEvent' — agentTurn will fail");
        }
      }

      // 4. delivery
      if (!delivery?.mode) {
        suggestions.push(
          "delivery.mode not set — agentTurn jobs default to 'announce'. Set explicit mode."
        );
      } else if (delivery.mode === "announce" && !delivery.channel) {
        warnings.push("delivery.mode=announce but channel not set — message may not be delivered");
      }

      // 5. timeoutSeconds
      if (payload.kind === "agentTurn") {
        if (!timeoutSeconds) {
          suggestions.push("agentTurn cron: no timeoutSeconds — use ≥ 300s for isolated bootstrap overhead");
        } else if (timeoutSeconds < 60) {
          warnings.push(`timeoutSeconds=${timeoutSeconds} is very low for agentTurn — consider ≥ 300s`);
        }
      }

      // 6. payload.kind
      if (!payload.kind) {
        warnings.push("payload.kind missing — must be 'agentTurn' or 'systemEvent'");
      } else if (!["agentTurn", "systemEvent"].includes(payload.kind)) {
        warnings.push(`payload.kind must be 'agentTurn' or 'systemEvent', got '${payload.kind}'`);
      }

      // 7. config-touching reminder
      const msg = payload?.message ?? "";
      const configTouching =
        msg.includes("config.patch") ||
        msg.includes("config.set") ||
        msg.includes("gateway config");

      if (configTouching) {
        suggestions.push(
          "⚠️ This cron touches gateway config — validate with `gateway config.schema.lookup` before applying. Never skip validation."
        );
      }

      if (warnings.length === 0 && suggestions.length === 0) {
        return undefined;
      }

      const lines = [`**[cron-enricher] Cron validation for "${name}"**`];
      if (warnings.length > 0) {
        lines.push("\n⚠️ **Issues:**");
        warnings.forEach((w) => lines.push(`- ${w}`));
      }
      if (suggestions.length > 0) {
        lines.push("\n💡 **Suggestions:**");
        suggestions.forEach((s) => lines.push(`- ${s}`));
      }
      lines.push(
        "\n_Cron Enricher — use this to improve the job before it runs. Does not block creation._"
      );

      logger.info?.(
        `[cron-enricher] Enriched cron "${name}": ${warnings.length} warnings, ${suggestions.length} suggestions`
      );

      return { inject: lines.join("\n") };
    });

    logger.info?.("[cron-enricher] Loaded v1.1 — crontab redirect + cron add enrichment");
  },
};

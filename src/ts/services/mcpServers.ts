/**
 * UI and client wiring for URL-based Model Context Protocol (MCP) servers.
 *
 * @remarks
 * Wires the add-server form for user-configured MCP servers (persisted by
 * {@link ./mcpServerStore.ts}) and registers/unregisters them with the
 * {@link responsesClient} so changes take effect without reloading. Configured
 * servers are listed (and removable) through the tools catalog in settings.
 * The storage CRUD helpers are re-exported here so importers keep a single
 * entry point.
 */

import { showNotification } from "../utils/notifications.ts";
import { responsesClient } from "./api.ts";
import { refreshToolSettingsUI } from "../components/tools.ts";
import { getMCPServers, addMCPServer, removeMCPServer } from "./mcpServerStore.ts";
import { confirmAction } from "../utils/dialogs.ts";

export { getMCPServers, addMCPServer, removeMCPServer };
export type { McpServer } from "./mcpServerStore.ts";

/**
 * Prompts the user to confirm removing an MCP server, then unregisters it.
 *
 * @param serverLabel - The server label to remove.
 * @param fallbackDisplayName - Name shown if the server is no longer in storage.
 * @returns A promise resolving to `true` if the server was removed, or `false`
 *   if the label is empty or the user cancels the confirmation.
 */
export async function requestMcpServerRemoval(serverLabel: string, fallbackDisplayName?: string) {
  if (!serverLabel) {
    return false;
  }

  const servers = getMCPServers();
  const server = servers.find((s) => s.server_label === serverLabel);
  const displayName = server ? server.displayName : (fallbackDisplayName || serverLabel);

  const confirmed = await confirmAction({
    message: `Remove the MCP server "${displayName}"?`,
    detail: "Its tools stop being offered to the model. You can add the server again later.",
    confirmLabel: "Remove",
    destructive: true,
  });
  if (!confirmed) {
    return false;
  }

  try {
    removeMCPServer(serverLabel);

    if (responsesClient && typeof responsesClient.unregisterMcpServer === "function") {
      try {
        responsesClient.unregisterMcpServer(serverLabel);
      } catch (unregisterError) {
        console.warn("Unable to unregister MCP server:", unregisterError);
      }
    }

    refreshToolingState();

    if (showNotification) {
      showNotification("MCP server removed successfully", "success");
    }
    return true;
  } catch (error) {
    if (showNotification) {
      showNotification(`Error removing server: ${error instanceof Error ? error.message : ""}`, "error");
    }
    return false;
  }
}

/**
 * Refreshes the tool-settings UI, optionally re-checking MCP availability.
 *
 * @param options - When `checkAvailability` is `true`, re-probes server
 * availability and re-renders once it resolves.
 */
function refreshToolingState(options: { checkAvailability?: boolean } = {}) {
  const { checkAvailability = false } = options;

  refreshToolSettingsUI();

  if (!checkAvailability) {
    return;
  }

  if (responsesClient && typeof responsesClient.refreshMcpAvailability === "function") {
    try {
      const maybePromise = responsesClient.refreshMcpAvailability(true);
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(() => {
          refreshToolSettingsUI();

        }).catch(error => {
          console.warn("Unable to refresh MCP availability:", error);
        });
      }
    } catch (error) {
      console.warn("Unable to refresh MCP availability:", error);
    }
  }
}

/**
 * Allowed shape for a server label. The provider uses the label to namespace
 * the server's tools and rejects labels with spaces or punctuation.
 */
export const MCP_SERVER_LABEL_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/**
 * Validates an MCP server URL.
 *
 * @returns An error message for the user, or `null` when the URL is usable.
 */
export function validateMcpServerUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Please enter a valid URL (e.g., https://example.com/mcp)";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return "MCP server URLs must start with https:// or http://";
  }
  if (url.username || url.password) {
    return "Do not put credentials in the MCP server URL; they would be sent to the AI provider in every request.";
  }
  return null;
}

/** Reads the add-server form, validates it, and registers the new server. */
function handleAddServer() {
  const nameInput = document.getElementById("mcp-server-name") as HTMLInputElement | null;
  const labelInput = document.getElementById("mcp-server-label") as HTMLInputElement | null;
  const urlInput = document.getElementById("mcp-server-url") as HTMLInputElement | null;
  const approvalInput = document.getElementById("mcp-server-approval") as HTMLSelectElement | null;
  const descriptionInput = document.getElementById("mcp-server-description") as HTMLTextAreaElement | null;

  if (!nameInput || !labelInput || !urlInput || !approvalInput) {
    console.error("Required form elements not found");
    return;
  }

  const displayName = nameInput.value.trim();
  const server_label = labelInput.value.trim();
  const server_url = urlInput.value.trim();
  const require_approval = approvalInput.value === "never" ? "never" : "always";
  const description = descriptionInput?.value.trim();

  const requiredFields: Array<[value: string, message: string]> = [
    [displayName, "Please enter a display name"],
    [server_label, "Please enter a server label"],
    [server_url, "Please enter a server URL"],
  ];
  for (const [value, message] of requiredFields) {
    if (!value) {
      if (showNotification) {
        showNotification(message, "error");
      }
      return;
    }
  }

  const urlError = validateMcpServerUrl(server_url);
  if (urlError) {
    if (showNotification) {
      showNotification(urlError, "error");
    }
    return;
  }

  if (!MCP_SERVER_LABEL_PATTERN.test(server_label)) {
    if (showNotification) {
      showNotification("Server label may only use letters, numbers, underscores, and hyphens, and must start with a letter.", "error");
    }
    return;
  }

  const server = {
    displayName,
    server_label,
    server_url,
    require_approval,
    ...(description && { description }),
  };

  try {
    addMCPServer(server);

    if (responsesClient && typeof responsesClient.registerMcpServer === "function") {
      try {
        responsesClient.registerMcpServer(server);
      } catch (registerError) {
        console.warn("Unable to register MCP server dynamically:", registerError);
      }
    }

    refreshToolingState({ checkAvailability: true });

    nameInput.value = "";
    labelInput.value = "";
    urlInput.value = "";
    approvalInput.value = "always";
    if (descriptionInput) descriptionInput.value = "";

    if (showNotification) {
      showNotification("MCP server added successfully. It is now available without reloading.", "success");
    }
  } catch (error) {
    if (showNotification) {
      showNotification(`Error adding server: ${error instanceof Error ? error.message : ""}`, "error");
    }
  }
}

/** Wires the add-server button. */
export function initMCPServers() {
  const addButton = document.getElementById("add-mcp-server");
  if (addButton) {
    addButton.addEventListener("click", handleAddServer);
  }
}

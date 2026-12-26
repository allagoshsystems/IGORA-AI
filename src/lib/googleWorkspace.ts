export class WorkspaceAuthExpiredError extends Error {
  constructor() {
    super("Your Google Workspace session expired. Please sign in with Google again.");
    this.name = "WorkspaceAuthExpiredError";
  }
}

export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  webViewLink?: string;
  size?: string;
}

export interface GmailMessageSummary {
  id: string;
  threadId: string;
  subject: string;
  from: string;
  date: string;
  snippet: string;
}

async function googleFetch(url: string, accessToken: string, init?: RequestInit) {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init?.headers || {}),
    },
  });
  if (res.status === 401) {
    throw new WorkspaceAuthExpiredError();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `Google API request failed (HTTP ${res.status}).`;
    throw new Error(msg);
  }
  return data;
}

// ==================== GOOGLE DRIVE ====================

export async function listDriveFiles(
  accessToken: string,
  query = "",
  mimeFilter?: string,
): Promise<DriveFileItem[]> {
  const clauses = ["trashed = false"];
  if (mimeFilter) {
    clauses.push(`mimeType = '${mimeFilter.replace(/'/g, "\\'")}'`);
  }
  if (query.trim()) {
    const safeQ = query.trim().replace(/'/g, "\\'");
    clauses.push(`name contains '${safeQ}'`);
  }
  const params = new URLSearchParams({
    pageSize: "20",
    fields: "files(id,name,mimeType,modifiedTime,webViewLink,size)",
    orderBy: "modifiedTime desc",
    q: clauses.join(" and "),
  });
  const data = await googleFetch(
    `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
    accessToken,
  );
  return Array.isArray(data.files) ? data.files : [];
}

export async function createDriveTextFile(
  accessToken: string,
  fileName: string,
  content: string,
  mimeType = "text/plain",
): Promise<{ id: string; name: string; webViewLink?: string }> {
  const metadata = { name: fileName, mimeType };
  const boundary = `igora_boundary_${Date.now()}`;
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${mimeType}; charset=UTF-8\r\n\r\n` +
    `${content}\r\n` +
    `--${boundary}--`;

  return googleFetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink",
    accessToken,
    {
      method: "POST",
      headers: {
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body,
    },
  );
}

// ==================== GOOGLE DOCS ====================

export async function readGoogleDocText(
  accessToken: string,
  documentId: string,
): Promise<{ title: string; text: string }> {
  const data = await googleFetch(
    `https://docs.googleapis.com/v1/documents/${encodeURIComponent(documentId)}`,
    accessToken,
  );
  const chunks: string[] = [];
  const elements = data?.body?.content ?? [];
  for (const el of elements) {
    if (el?.paragraph?.elements) {
      const line = el.paragraph.elements
        .map((pe: any) => pe?.textRun?.content || "")
        .join("");
      if (line.trim()) chunks.push(line.trim());
    } else if (el?.table?.tableRows) {
      for (const row of el.table.tableRows) {
        const cells = (row.tableCells || []).map((cell: any) =>
          (cell.content || [])
            .map((c: any) =>
              (c?.paragraph?.elements || []).map((pe: any) => pe?.textRun?.content || "").join("").trim(),
            )
            .join(" ")
            .trim(),
        );
        if (cells.some(Boolean)) chunks.push(cells.join(" | "));
      }
    }
  }
  return {
    title: String(data?.title || "Untitled Document"),
    text: chunks.join("\n\n").slice(0, 20000),
  };
}

// ==================== GOOGLE SHEETS ====================

export async function getSpreadsheetInfo(
  accessToken: string,
  spreadsheetId: string,
): Promise<{ title: string; sheets: string[] }> {
  const data = await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=properties.title,sheets.properties.title`,
    accessToken,
  );
  const sheets = (data?.sheets ?? [])
    .map((s: any) => s?.properties?.title)
    .filter((t: unknown): t is string => typeof t === "string" && t.length > 0);
  return {
    title: String(data?.properties?.title || "Spreadsheet"),
    sheets,
  };
}

export async function readSheetTabValues(
  accessToken: string,
  spreadsheetId: string,
  sheetTitle: string,
): Promise<string[][]> {
  const escapedTab = sheetTitle.replace(/'/g, "''");
  const range = encodeURIComponent(`'${escapedTab}'!A1:Z50`);
  const data = await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${range}`,
    accessToken,
  );
  return Array.isArray(data?.values) ? data.values : [];
}

export async function appendSheetRow(
  accessToken: string,
  spreadsheetId: string,
  sheetTitle: string,
  rowValues: string[],
): Promise<void> {
  const escapedTab = sheetTitle.replace(/'/g, "''");
  const range = encodeURIComponent(`'${escapedTab}'!A1`);
  await googleFetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${range}:append?valueInputOption=USER_ENTERED`,
    accessToken,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ values: [rowValues] }),
    },
  );
}

// ==================== GMAIL ====================

export async function listRecentGmailMessages(
  accessToken: string,
  query = "",
): Promise<GmailMessageSummary[]> {
  const params = new URLSearchParams({ maxResults: "12" });
  if (query.trim()) params.set("q", query.trim());
  const listData = await googleFetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?${params.toString()}`,
    accessToken,
  );
  const refs: Array<{ id: string; threadId: string }> = Array.isArray(listData?.messages)
    ? listData.messages
    : [];

  const details = await Promise.all(
    refs.slice(0, 10).map(async (ref) => {
      const msg = await googleFetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(ref.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
        accessToken,
      );
      const headers: Array<{ name: string; value: string }> = msg?.payload?.headers || [];
      const getH = (name: string) =>
        headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";
      return {
        id: ref.id,
        threadId: ref.threadId,
        subject: getH("Subject") || "(No Subject)",
        from: getH("From") || "Unknown sender",
        date: getH("Date") || "",
        snippet: String(msg?.snippet || ""),
      };
    }),
  );

  return details;
}

function encodeBase64UrlUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function createOrSendGmailMessage(
  accessToken: string,
  params: { to: string; subject: string; body: string; sendNow: boolean },
): Promise<{ id: string }> {
  const mime = [
    `To: ${params.to.replace(/[\r\n]/g, "")}`,
    `Subject: ${params.subject.replace(/[\r\n]/g, "")}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    params.body,
  ].join("\r\n");

  const raw = encodeBase64UrlUtf8(mime);

  if (params.sendNow) {
    return googleFetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      accessToken,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ raw }),
      },
    );
  }

  return googleFetch(
    "https://gmail.googleapis.com/gmail/v1/users/me/drafts",
    accessToken,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: { raw } }),
    },
  );
}

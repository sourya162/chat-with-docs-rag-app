export type DocumentStatus = "processing" | "ready" | "error";

export interface DocumentItem {
  id: string;
  filename: string;
  version: number;
  status: DocumentStatus;
  error: string | null;
  size: number;
  created_at: string;
}

export interface Citation {
  n: number;
  documentId: string;
  filename: string;
  version: number;
  page: number;
  snippet: string;
}

export interface ChatAnswer {
  found: boolean;
  answer: string;
  citations: Citation[];
}

export interface ChatExchange extends ChatAnswer {
  id: string;
  question: string;
  createdAt: string;
}

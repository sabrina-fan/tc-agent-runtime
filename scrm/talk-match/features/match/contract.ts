export const maxQuestionLength = 4000;
export const apiPath = '/apps/2-1/api';

export type SourceRef = {
  caseId: string;
  fragmentId: string;
  snapshot: string;
};

export type Message = {
  id: string;
  time: string;
  role: '老师' | '学员';
  text: string;
};

export type Match = {
  source: SourceRef;
  teacher: string;
  student: string;
  start: string;
  messages: Message[];
};

export type SearchResult = {
  question: string;
  results: Match[];
};

export type Conversation = {
  teacher: string;
  student: string;
  snapshot: string;
  messages: (Message & { matched: boolean })[];
  pagination: {
    from: number;
    to: number;
    total: number;
    focusCursor: number;
    previousCursor?: number;
    nextCursor?: number;
  };
};

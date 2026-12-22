export interface VoiceSessionConfig {
    sessionId: string;
    initialContext?: string;
    supervisorRelay?: (parameters: unknown) => Promise<string>;
    token?: string;
    signedUrl?: string;
    textOnly?: boolean;
}

export interface VoiceSession {
    startSession(config: VoiceSessionConfig): Promise<string | null>;
    endSession(): Promise<void>;
    sendTextMessage(message: string): void;
    sendContextualUpdate(update: string): void;
}

export type ConversationStatus = 'disconnected' | 'connecting' | 'connected';
export type ConversationMode = 'idle' | 'speaking' | 'listening';

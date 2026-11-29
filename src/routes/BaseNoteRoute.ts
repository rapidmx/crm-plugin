///////////////////////////////////////////////////////////////////////////////
// Copyright (C) 2026 Jean-Philippe Steinmetz. All rights reserved.
// SPDX-License-Identifier: MPL-2.0
///////////////////////////////////////////////////////////////////////////////
import { ObjectDecorators, type JWTUser } from "@rapidrest/core";
import { ModelUtils, RouteDecorators } from "@rapidrest/service-core";
import { type BlobStore } from "@rapidmx/restapi";
import { CrmNote, CrmObjectType, NoteAttachment, TimelineKind, WorkspaceAction } from "../models/types.js";
import { MAX_LONG_TEXT, badRequest, readBoolean, readText } from "../util/Validation.js";
import { notFound } from "../util/WorkspaceAccess.js";
import { BaseWorkspaceRecordRoute, WriteContext } from "./BaseWorkspaceRecordRoute.js";
const { Inject } = ObjectDecorators;
const { Get, Param, Response, User: AuthUser } = RouteDecorators;

/** The `BlobStore` prefix every note attachment is stored under. */
export const NOTE_BLOB_PREFIX = "crm-notes";

/** The fields a note carries, as a row writer (the integration API, an import) supplies them. */
export interface NoteRow {
    subjectType: CrmObjectType;
    subjectUid: string;
    body: string;
    /** The note's author's user uid, or "" when nobody in particular (like an integration key) wrote it. */
    authorUserUid: string;
    attachment?: NoteAttachment;
}

/**
 * Notes on contacts and companies (`/api/mail/crm/notes`) - see `BaseWorkspaceRecordRoute` for the endpoints. `GET /:workspaceUid`
 * takes `subjectUid` to list one record's notes. A new note also goes on its record's timeline; deleting it takes it off.
 *
 * A note may carry one attached document (`attachment`, the file in the server's `BlobStore` under `crm-notes/`): an
 * integration API key writes it (`addNoteRow()`), any member who can read the workspace downloads it
 * (`GET /:workspaceUid/:uid/file`), and deleting the note deletes the file's blob with it.
 */
export abstract class BaseNoteRoute extends BaseWorkspaceRecordRoute<CrmNote> {
    protected readonly model = "note" as const;
    protected readonly pushType: string = "CrmNote";

    @Inject("BlobStore")
    protected blobStore?: BlobStore;

    protected async readCreate(body: Record<string, unknown>, context: WriteContext): Promise<Partial<CrmNote>> {
        const subject = await this.requireSubject(context.workspaceUid, body.subjectType, body.subjectUid);
        return {
            ...subject,
            body: readText(body, "body", { required: true, max: MAX_LONG_TEXT })!,
            pinned: readBoolean(body, "pinned") ?? false,
            authorUserUid: context.user.uid.toLowerCase(),
            // The member API doesn't take an attachment from create requests: the blob key is minted by whatever wrote
            // the file (today the integration route), never tripped in from the outside. A member-authored attachment
            // upload would be its own endpoint.
        };
    }

    protected async readUpdate(body: Record<string, unknown>, existing: CrmNote): Promise<Partial<CrmNote>> {
        if (
            (body.subjectType !== undefined && body.subjectType !== existing.subjectType) ||
            (body.subjectUid !== undefined && body.subjectUid !== existing.subjectUid)
        ) {
            throw badRequest("A note can't move to another record.");
        }
        const fields: Partial<CrmNote> = {};
        const text: string | null | undefined = readText(body, "body", { max: MAX_LONG_TEXT });
        if (text === null) {
            throw badRequest("'body' is required.");
        }
        if (text !== undefined) {
            fields.body = text;
        }
        const pinned: boolean | undefined = readBoolean(body, "pinned");
        if (pinned !== undefined) {
            fields.pinned = pinned;
        }
        return fields;
    }

    public override async afterWrite(record: CrmNote, before: CrmNote | undefined, _body: Record<string, unknown>, context: WriteContext): Promise<void> {
        if (!before) {
            await this.addTimeline({
                workspaceUid: context.workspaceUid,
                subjectType: record.subjectType,
                subjectUid: record.subjectUid,
                kind: TimelineKind.NOTE,
                summary: record.body.length > 200 ? `${record.body.slice(0, 197)}...` : record.body,
                actorUserUid: record.authorUserUid,
                refUid: record.uid,
            });
        }
    }

    protected override async afterDelete(record: CrmNote, context: WriteContext): Promise<void> {
        await (await this.repo("timelineEvent")).truncate(
            { workspaceUid: ModelUtils.literal(context.workspaceUid), refUid: ModelUtils.literal(record.uid) },
            { ignoreACL: true, skipPush: true },
        );
        // One file per note ever: the blob goes with the row (in case of a delete failure the row itself stays too).
        if (record.attachment && this.blobStore) {
            await this.blobStore.delete(record.attachment.blobKey).catch(() => undefined);
        }
    }

    protected override listQuery(query: Record<string, unknown>): Record<string, unknown> {
        return typeof query.subjectUid === "string" && query.subjectUid.length > 0 && query.subjectUid.length <= 64
            ? { subjectUid: ModelUtils.literal(query.subjectUid) }
            : {};
    }

    /** The note's attached file, as a download, for a member who can read the workspace. */
    @Get("/:workspaceUid/:uid/file")
    public async readFile(
        @Param("workspaceUid") workspaceUid: string,
        @Param("uid") uid: string,
        @Response res: any,
        @AuthUser user?: JWTUser,
    ): Promise<void> {
        await this.requireAccess(user, workspaceUid, WorkspaceAction.READ);
        const record: CrmNote = await this.requireRecord(workspaceUid, uid);
        const attachment: NoteAttachment | undefined = record.attachment;
        if (!attachment || !this.blobStore) {
            throw notFound();
        }
        let file: Buffer;
        try {
            file = await this.blobStore.get(attachment.blobKey);
        } catch {
            throw notFound();
        }
        res.setHeader("content-type", attachment.contentType);
        res.setHeader("content-length", String(file.length));
        // Attachment, not inline: a report or agreement downloads as a file named after itself.
        res.setHeader("content-disposition", `attachment; filename="${sanitizeFileName(attachment.fileName)}"`);
        res.send(file);
    }

    /**
     * Creates one note from a row writer (`userUid` "" when nobody in particular wrote it, as the integration API
     * does), with the same checks and side effects as the API: the timeline entry included, nothing else.
     */
    public async addNoteRow(workspaceUid: string, userUid: string, row: NoteRow): Promise<CrmNote> {
        const context: WriteContext = { workspaceUid, user: { uid: userUid } as JWTUser };
        if (row.attachment) {
            await this.requireAttachmentShape(row.attachment);
        }
        const repo = await this.records();
        const modelClass: any = this.classes[this.model];
        const record: CrmNote = await repo.create(
            new modelClass({ ...row, workspaceUid, pinned: false }),
            { ignoreACL: true, skipPush: true },
        );
        await this.afterWrite(record, undefined, {}, context);
        return record;
    }

    private async requireAttachmentShape(attachment: NoteAttachment): Promise<void> {
        if (
            typeof attachment.blobKey !== "string" ||
            !attachment.blobKey.startsWith(`${NOTE_BLOB_PREFIX}/`) ||
            attachment.blobKey.length > 256
        ) {
            throw badRequest("The attachment's blob key must be a note blob key.");
        }
        if (typeof attachment.fileName !== "string" || attachment.fileName.length === 0 || attachment.fileName.length > 255) {
            throw badRequest("The attachment's file name must not be empty.");
        }
        if (typeof attachment.contentType !== "string" || attachment.contentType.length === 0 || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(attachment.contentType)) {
            throw badRequest("The attachment's content type must be a MIME type.");
        }
        if (typeof attachment.byteSize !== "number" || !Number.isInteger(attachment.byteSize) || attachment.byteSize <= 0) {
            throw badRequest("The attachment's byte size must be a positive integer.");
        }
    }
}

/** A content-disposition-safe file name: quotes, control chars, CR/LF and non-ASCII dropped from the copy in the header. */
function sanitizeFileName(name: string): string {
    // (The original name is honored as-is everywhere else - this only sanitizes the wire header's copy.)
    // eslint-disable-next-line no-control-regex
    const cleaned: string = name.replace(/[\x00-\x1f\x7f"\\]/g, "_").replace(/[^\x20-\x7e]/g, "_").trim();
    return cleaned.length > 0 ? cleaned.slice(0, 200) : "file";
}

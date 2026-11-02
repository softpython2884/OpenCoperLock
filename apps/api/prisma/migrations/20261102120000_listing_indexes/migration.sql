-- Composite indexes for the hot "list this folder" queries (Drive, Shared Spaces, folder tree).
CREATE INDEX "FileObject_ownerId_folderId_deletedAt_idx" ON "FileObject"("ownerId", "folderId", "deletedAt");
CREATE INDEX "FileObject_spaceId_folderId_deletedAt_idx" ON "FileObject"("spaceId", "folderId", "deletedAt");
CREATE INDEX "Folder_ownerId_spaceId_deletedAt_idx" ON "Folder"("ownerId", "spaceId", "deletedAt");

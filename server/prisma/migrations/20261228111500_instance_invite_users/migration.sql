-- AlterTable
ALTER TABLE "instance_invites" ADD COLUMN     "issued_to_userid" TEXT NOT NULL,
ADD COLUMN     "used_by_userid" TEXT;

-- AddForeignKey
ALTER TABLE "instance_invites" ADD CONSTRAINT "instance_invites_issued_to_userid_fkey" FOREIGN KEY ("issued_to_userid") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "instance_invites" ADD CONSTRAINT "instance_invites_used_by_userid_fkey" FOREIGN KEY ("used_by_userid") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

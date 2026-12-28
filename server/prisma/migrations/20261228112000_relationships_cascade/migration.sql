-- DropForeignKey
ALTER TABLE "relationships" DROP CONSTRAINT "relationships_user_id_1_fkey";

-- DropForeignKey
ALTER TABLE "relationships" DROP CONSTRAINT "relationships_user_id_2_fkey";

-- AddForeignKey
ALTER TABLE "relationships" ADD CONSTRAINT "relationships_user_id_1_fkey" FOREIGN KEY ("user_id_1") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "relationships" ADD CONSTRAINT "relationships_user_id_2_fkey" FOREIGN KEY ("user_id_2") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- DropIndex
DROP INDEX "MfProduct_name_trgm_idx";

-- AlterTable
ALTER TABLE "Bundle" ADD COLUMN     "is_velvet" BOOLEAN NOT NULL DEFAULT false;

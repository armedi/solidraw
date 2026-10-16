import { AssetRecordType, getHashForString, type Editor, type TLAssetId } from "tldraw";

/** Ensure a tldraw asset record exists for a JSX `src` URL (src lives on the asset, not the shape). */
export function ensureMediaAssetId(
  editor: Editor,
  src: string,
  w: number,
  h: number,
  mediaType: "image" | "video",
): TLAssetId {
  const id = AssetRecordType.createId(getHashForString(src));
  if (!editor.getAsset(id)) {
    editor.createAssets([
      {
        id,
        typeName: "asset",
        type: mediaType,
        props: {
          name: src.split("/").pop() ?? mediaType,
          src,
          w,
          h,
          fileSize: 1,
          mimeType: mediaType === "image" ? "image/png" : "video/mp4",
          isAnimated: mediaType === "video",
        },
        meta: {},
      },
    ]);
  }
  return id;
}

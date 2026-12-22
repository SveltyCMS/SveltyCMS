/**
 * @file src/widgets/core/media-upload/types.ts
 * @description Type definitions for the Media widget.
 *
 * @features
 * - **Strongly Typed**: Defines clear configuration options and data shapes.
 * - **Extensible**: Easily supports new media types and configurations.
 */

/**
 * Defines the properties unique to the Media widget, configured in the collection builder.
 */
export interface MediaProps {
  /**
   * An array of allowed MIME types (e.g., ['image/jpeg', 'image/png', 'video/mp4']).
   * An empty array allows all types.
   * @default []
   */
  allowedTypes?: string[];
  /**
   * Allow the user to select multiple files.
   * @default false
   */
  multiupload?: boolean;

  /**
   * Placeholder text for the add media button.
   * @default '+ Add Media'
   */
  placeholder?: string;

  /** ATAG 2.0 B.2.1: Whether to show alt-text input field for accessible media descriptions */
  altText?: boolean;

  // Index signature to satisfy WidgetProps constraint
  [key: string]: unknown;
}

/**
 * Represents the resolved data of a single media file, fetched from the database.
 * This is used by the Svelte components for displaying previews and metadata.
 */
export interface MediaFile {
  _id: string;
  name: string;
  size: number;
  thumbnailUrl: string; // URL to a smaller thumbnail
  type: string; // MIME Type
  url: string; // URL to the original file
  hash?: string;
  /** Original pixel dimensions when known (image editor round-trip). */
  width?: number;
  height?: number;
  /** Technical metadata (focalPoint, aiTags, …) so the editor round-trips it. */
  metadata?: Record<string, unknown>;
  /** Flattened metadata.aiTags preview tags for the widget tile. */
  aiTags?: string[];
}

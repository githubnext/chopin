type DiagramTextRole = "label" | "sub" | "tag" | "edge";
type DiagramTextProperty =
	| "font-size"
	| "line-height"
	| "font-weight"
	| "font-family"
	| "tracking"
	| "text-transform";

export const diagramTypographyVariables: Readonly<
	Record<`--diagram-${DiagramTextRole}-${DiagramTextProperty}`, string>
>;

/** A canvas label role's fixed, measured type. */
type DiagramTextStyle = Readonly<{
	size: number;
	lineHeight: number;
	weight: number;
	fontFamily: string;
	mono: boolean;
	tracking: number;
	upper: boolean;
}>;

export const DIAGRAM_TYPE: Readonly<Record<DiagramTextRole, DiagramTextStyle>>;

export const LABEL_BOX: Readonly<{
	paddingInline: number;
	paddingBlock: number;
	detailGap: number;
	tagGap: number;
	tagInset: number;
	badgePaddingInline: number;
	badgePaddingBlock: number;
	tablePaddingInline: number;
	tablePaddingBlock: number;
	tableRowPaddingBlock: number;
}>;

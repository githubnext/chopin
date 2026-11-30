import { Slider as SliderPrimitive } from "@base-ui/react/slider";
// Loaded with the first slider, not in the stylesheet every page starts with.
import "./slider.css";

export type SliderProps =
	& Omit<SliderPrimitive.Root.Props<number>, "className" | "children">
	& {
		className?: string;
		/** Names the thumb, which a screen reader announces; or `aria-labelledby` names it. */
		"aria-label"?: string;
		"aria-labelledby"?: string;
		/** What a screen reader says for a value, such as `8 GiB` for 8. */
		valueText?: (value: number) => string;
	};

/**
 * One value on a track between `min` and `max`, set by dragging its thumb, pressing the track, or
 * the arrow, Page and Home and End keys on the thumb: Base UI's Slider, whose thumb is a native
 * range input, in Chopin's tokens.
 */
export function Slider(
	{
		className = "",
		valueText,
		"aria-label": label,
		"aria-labelledby": labelledBy,
		...props
	}: SliderProps,
) {
	return (
		<SliderPrimitive.Root
			{...props}
			className={`cv-slider ${className}`.trim()}
			data-slot="slider"
			thumbAlignment="edge"
		>
			<SliderPrimitive.Control className="cv-slider-control" data-slot="slider-control">
				<SliderPrimitive.Track className="cv-slider-track" data-slot="slider-track">
					<SliderPrimitive.Indicator className="cv-slider-indicator" data-slot="slider-indicator" />
					<SliderPrimitive.Thumb
						aria-label={label}
						aria-labelledby={labelledBy}
						className="cv-slider-thumb"
						data-slot="slider-thumb"
						{...valueText ? { getAriaValueText: (_text, value) => valueText(value) } : {}}
					/>
				</SliderPrimitive.Track>
			</SliderPrimitive.Control>
		</SliderPrimitive.Root>
	);
}

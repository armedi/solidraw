import clsx from "clsx";
import type { JSX } from "solid-js";

export interface CardProps {
  title: string;
  index?: number;
  highlighted?: boolean;
  children?: JSX.Element;
}

export function Card(props: CardProps) {
  return (
    <col
      class={clsx("card", props.highlighted && "card--highlighted")}
      data-index={props.index}
    >
      <text class="card__title">{props.title}</text>
      <box class="card__body">{props.children}</box>
    </col>
  );
}

export default Card;

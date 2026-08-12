interface GreetProps {
  name: string;
  count?: number;
}

export function Greet({ name, count = 1 }: GreetProps) {
  return (
    <section>
      <h1>Hello, {name}</h1>
      <p>
        You have visited {count} time{count === 1 ? "" : "s"}.
      </p>
    </section>
  );
}

export const TSX_TAG = "tsx-pkg";

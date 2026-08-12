export function Card({ title, children }) {
  return (
    <article>
      <header>{title}</header>
      <div>{children}</div>
    </article>
  );
}

export const JSX_TAG = "jsx-pkg";

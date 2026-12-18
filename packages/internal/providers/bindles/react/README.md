# React Bindle adapter

Use `reactEntrypoint` from `@hobo-labs/sdk/adapters/react` with React 19 and
React DOM 19. Pass a function that returns a React tree for each request.
The adapter streams server-rendered HTML and passes request cancellation
through to React. The application owns client-side hydration.

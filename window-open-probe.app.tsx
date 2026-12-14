import { mount, Text } from "nsh";
import { Window } from "nsh/desktop";

mount(() => <Text>window open probe</Text>);

setTimeout(() => {
  Window.open(() => <Text>probe window</Text>, { id: "probe", title: "probe" });
  Window.open(() => <Text>other window</Text>, { id: "other", title: "other" });
  Window.open(() => <Text>probe window again</Text>, { id: "probe", title: "probe" });
}, 0);

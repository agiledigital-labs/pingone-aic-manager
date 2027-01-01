import java.util.ArrayList;
import java.util.Collection;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The map a script is handed where AIC hands over a JSON object as a {@code java.util.Map}: a
 * social provider's raw profile, and every object inside it. Rhino presents it as a {@code
 * [object JavaMap]}, so dot access, {@code in}, {@code for…in}, {@code Object.keys},
 * {@code JSON.stringify}, a missing name's {@code undefined}, an ignored {@code delete} and the
 * missing {@code hasOwnProperty} are the engine's own answers, not ours.
 *
 * <p>What is ours was measured (docs/api/12-script-bindings-matrix.md, "Social IdP profile
 * transformation"): {@code String(v)} is JSON with spaces and doubles, {@code keys()} is a list,
 * {@code values()} is a list, and the two sets are refused by the class shutter, {@code keySet()}
 * as {@code java.util.LinkedHashMap$LinkedKeySet} and {@code entrySet()} as {@code
 * java.util.HashSet}.
 *
 * <p>{@code equals} and {@code hashCode} are identity, as {@link SequenceFacade}'s are.
 */
public final class MapFacade implements Map<String, Object> {
  private final Map<String, Object> map;

  MapFacade(Map<String, Object> map) {
    this.map = map;
  }

  /** The map behind the facade, for the harness's own reads. */
  Map<String, Object> delegate() {
    return map;
  }

  /**
   * JSON as a script sees it here: objects and arrays as facades, and every number a double, or with
   * {@code whole} a whole number as it is, which is how AIC prints one it keeps in node state.
   */
  static Object present(Object json, boolean whole) {
    if (json instanceof Map) {
      Map<String, Object> out = new LinkedHashMap<String, Object>();
      for (Map.Entry<?, ?> entry : ((Map<?, ?>) json).entrySet()) {
        out.put(String.valueOf(entry.getKey()), present(entry.getValue(), whole));
      }
      return new MapFacade(out);
    }
    if (json instanceof List) {
      List<Object> out = new ArrayList<Object>();
      for (Object item : (List<?>) json) out.add(present(item, whole));
      return new SequenceFacade(out);
    }
    return json instanceof Number && !(whole && (json instanceof Integer || json instanceof Long)) ? (Object) Double.valueOf(((Number) json).doubleValue()) : json;
  }

  public List<Object> keys() { return new SequenceFacade(new ArrayList<Object>(map.keySet())); }

  @Override public int size() { return map.size(); }
  @Override public boolean isEmpty() { return map.isEmpty(); }
  @Override public boolean containsKey(Object key) { return map.containsKey(key); }
  @Override public boolean containsValue(Object value) { return map.containsValue(value); }
  @Override public Object get(Object key) { return map.get(key); }
  @Override public Object put(String key, Object value) { return map.put(key, value); }
  @Override public Object remove(Object key) { return map.remove(key); }
  @Override public void putAll(Map<? extends String, ?> m) { map.putAll(m); }
  @Override public void clear() { map.clear(); }
  @Override public Set<String> keySet() { return map.keySet(); }
  @Override public Collection<Object> values() { return new SequenceFacade(new ArrayList<Object>(map.values())); }

  /**
   * A HashSet because that is the class the shutter refuses, and the engine's own JSON.stringify
   * walks it. Entries hash by content, so a profile serialises in the order AIC gives it.
   */
  @Override
  public Set<Map.Entry<String, Object>> entrySet() {
    Set<Map.Entry<String, Object>> out = new HashSet<Map.Entry<String, Object>>();
    for (Map.Entry<String, Object> entry : map.entrySet()) out.add(new Entry(entry));
    return out;
  }

  private static final class Entry extends java.util.AbstractMap.SimpleEntry<String, Object> {
    Entry(Map.Entry<String, Object> entry) { super(entry); }

    @Override public int hashCode() { return getKey().hashCode() ^ contentHash(getValue()); }
    @Override public boolean equals(Object other) { return this == other; }
  }

  private static int contentHash(Object value) {
    int hash;
    if (value instanceof org.mozilla.javascript.Wrapper) {
      value = ((org.mozilla.javascript.Wrapper) value).unwrap();
    }
    if (value instanceof MapFacade) {
      hash = 0;
      for (Map.Entry<String, Object> entry : ((MapFacade) value).map.entrySet()) {
        hash += entry.getKey().hashCode() ^ contentHash(entry.getValue());
      }
      return hash;
    }
    if (value instanceof List) {
      hash = 1;
      for (Object item : (List<?>) value) hash = 31 * hash + contentHash(item);
      return hash;
    }
    return value == null ? 0 : value instanceof CharSequence ? value.toString().hashCode() : value.hashCode();
  }

  @Override
  public String toString() {
    StringBuilder out = new StringBuilder();
    render(out, this);
    return out.toString();
  }

  private static void render(StringBuilder out, Object value) {
    if (value instanceof org.mozilla.javascript.Wrapper) {
      value = ((org.mozilla.javascript.Wrapper) value).unwrap();
    }
    if (value instanceof Map) {
      Map<?, ?> map = value instanceof MapFacade ? ((MapFacade) value).map : (Map<?, ?>) value;
      String separator = " ";
      out.append('{');
      for (Map.Entry<?, ?> entry : map.entrySet()) {
        out.append(separator).append(Json.quote(String.valueOf(entry.getKey()))).append(": ");
        render(out, entry.getValue());
        separator = ", ";
      }
      out.append(map.isEmpty() ? "  }" : " }");
    } else if (value instanceof List) {
      String separator = " ";
      out.append('[');
      for (Object item : (List<?>) value) {
        out.append(separator);
        render(out, item);
        separator = ", ";
      }
      out.append(((List<?>) value).isEmpty() ? "  ]" : " ]");
    } else if (value instanceof CharSequence) {
      out.append(Json.quote(value.toString()));
    } else {
      out.append(value == org.mozilla.javascript.Undefined.instance ? "null" : String.valueOf(value));
    }
  }
}

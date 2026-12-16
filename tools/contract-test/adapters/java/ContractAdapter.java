package sdk.contract;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.google.gson.JsonParser;
import com.microsoft.kiota.ApiException;
import com.microsoft.kiota.serialization.AdditionalDataHolder;
import com.microsoft.kiota.serialization.JsonParseNode;
import com.microsoft.kiota.serialization.JsonSerializationWriter;
import com.microsoft.kiota.serialization.Parsable;
import com.microsoft.kiota.serialization.ValuedEnum;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Parameter;
import java.lang.reflect.ParameterizedType;
import java.lang.reflect.Modifier;
import java.lang.reflect.Type;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;

public final class ContractAdapter {
    private static final ObjectMapper JSON = new ObjectMapper();
    private record Target(String name, Object client, Method method) {}

    private ContractAdapter() {}

    public static void main(String[] args) throws Exception {
        JsonNode manifest = JSON.readTree(Path.of(System.getenv("CONTRACT_CASES")).toFile());
        ArrayNode results = JSON.createArrayNode();
        try (AutoCloseable sdk = openSdk(manifest.get("port").asInt())) {
            for (JsonNode testCase : manifest.get("cases")) {
                results.add(invokeCase(sdk, testCase));
            }
        }
        Files.writeString(Path.of(System.getenv("CONTRACT_RESULTS")), JSON.writeValueAsString(results));
    }

    private static AutoCloseable openSdk(int port) throws Exception {
        SdkDiscovery.Classes sdkClasses = SdkDiscovery.find();
        Class<?> configurationClass = sdkClasses.configuration();
        var constructor = SdkDiscovery.localConfigurationConstructor(configurationClass);
        Object defaults = configurationClass.getConstructor().newInstance();
        Object[] arguments = new Object[constructor.getParameterCount()];
        Parameter[] parameters = constructor.getParameters();
        for (int index = 0; index < parameters.length - 1; index++) {
            if (!parameters[index].isNamePresent()) {
                throw new IllegalStateException("SDK configuration must be compiled with -parameters");
            }
            String name = parameters[index].getName();
            String getter = "get" + Character.toUpperCase(name.charAt(0)) + name.substring(1);
            String defaultUrl = (String) configurationClass.getMethod(getter).invoke(defaults);
            URI original = URI.create(defaultUrl);
            arguments[index] = new URI("http", null, "127.0.0.1", port,
                original.getPath(), original.getQuery(), original.getFragment()).toString();
        }
        arguments[arguments.length - 1] = Set.of("127.0.0.1");
        Object config = constructor.newInstance(arguments);
        configurationClass.getMethod("setAccessToken", String.class).invoke(config, "contract-token");
        return (AutoCloseable) sdkClasses.client().getConstructor(configurationClass).newInstance(config);
    }

    private static ObjectNode invokeCase(Object sdk, JsonNode testCase) throws Exception {
        ObjectNode result = JSON.createObjectNode();
        try {
            if (testCase.get("id").asText().startsWith("graphql:")) {
                Field graphQL = sdk.getClass().getField("graphQL");
                Object client = graphQL.get(sdk);
                if (testCase.path("invocation").asText().equals("typed")) {
                    result.set("response", invokeTypedGraphql(client, testCase));
                    return result;
                }
                Method method = java.util.Arrays.stream(client.getClass().getMethods())
                    .filter(candidate -> candidate.getName().equals("executeRawUnsafe")
                        && candidate.getParameterCount() == 4).findFirst()
                    .orElseThrow(() -> new IllegalArgumentException("GraphQL facade has no executeRawUnsafe method"));
                Object options = method.getParameterTypes()[3].getConstructor().newInstance();
                options.getClass().getMethod("addHeader", String.class, String.class)
                    .invoke(options, "X-Contract-Case-Id", testCase.get("id").asText());
                JsonNode body = testCase.get("body");
                Object variables = JSON.convertValue(body.get("variables"), Map.class);
                result.set("response", (JsonNode) method.invoke(client, body.get("query").asText(), variables, null, options));
                return result;
            }
            String surface = testCase.get("id").asText().split(":", 2)[0];
            String operationId = testCase.get("operationId").asText();
            Target target = findTarget(sdk, surface, operationId + "Async");
            Object[] parameters = arguments(target.method(), testCase);
            Object response = ((CompletableFuture<?>) target.method().invoke(target.client(), parameters)).join();
            if (response instanceof InputStream stream && testCase.get("response").isNull()) {
                try (stream) {
                    stream.transferTo(OutputStream.nullOutputStream());
                }
                result.set("response", JSON.nullNode());
            } else {
                result.set("response", response == null ? JSON.nullNode() : serialize(response));
            }
        } catch (Exception error) {
            Throwable cause = error;
            while ((cause instanceof InvocationTargetException || cause instanceof CompletionException)
                    && cause.getCause() != null) {
                cause = cause.getCause();
            }
            if (testCase.get("status").asInt() >= 400 && cause instanceof ApiException apiError) {
                result.put("status", apiError.getResponseStatusCode());
                if (apiError instanceof Parsable model) {
                    result.set("response", serialize(model));
                }
            } else {
                result.put("error", cause.toString());
            }
        }
        return result;
    }

    private static JsonNode invokeTypedGraphql(Object client, JsonNode testCase) throws Exception {
        String operation = testCase.get("operationId").asText();
        Method method = findMethod(client.getClass(), Character.toLowerCase(operation.charAt(0))
            + operation.substring(1) + "Future");
        if (method == null) throw new IllegalArgumentException("Generated GraphQL method missing: " + operation);
        JsonNode names = testCase.get("variableNames");
        if (method.getParameterCount() != names.size() + 1) {
            throw new IllegalArgumentException("GraphQL variable count mismatch: " + method);
        }
        Object[] arguments = new Object[method.getParameterCount()];
        for (int index = 0; index < names.size(); index++) {
            String name = names.get(index).asText();
            JsonNode variable = testCase.get("body").get("variables").get(name);
            arguments[index] = variable == null ? null : graphqlInput(variable, method.getGenericParameterTypes()[index]);
        }
        arguments[arguments.length - 1] = null;
        Object response = ((CompletableFuture<?>) method.invoke(client, arguments)).join();
        return graphqlOutput(response, testCase.get("response").get("data").get(testCase.get("rootField").asText()));
    }

    private static Object graphqlInput(JsonNode value, Type type) throws Exception {
        if (value == null || value.isNull()) return null;
        Class<?> target = type instanceof Class<?> clazz ? clazz : (Class<?>) ((ParameterizedType) type).getRawType();
        if (target.getName().equals("com.apollographql.apollo.api.Optional")) {
            Type wrapped = ((ParameterizedType) type).getActualTypeArguments()[0];
            Object item = graphqlInput(value, wrapped);
            return target.getMethod("present", Object.class).invoke(null, item);
        }
        if (target == String.class) return value.asText();
        if (target == Object.class) return JSON.convertValue(value, Object.class);
        if (target == int.class || target == Integer.class) return value.asInt();
        if (target == double.class || target == Double.class) return value.asDouble();
        if (target == boolean.class || target == Boolean.class) return value.asBoolean();
        if (target.isEnum()) {
            for (Object constant : target.getEnumConstants()) {
                if (constant.toString().equals(value.asText()) || ((Enum<?>) constant).name().equals(value.asText())) {
                    return constant;
                }
            }
            throw new IllegalArgumentException("Unknown GraphQL enum " + target + ": " + value);
        }
        if (List.class.isAssignableFrom(target)) {
            Type element = ((ParameterizedType) type).getActualTypeArguments()[0];
            List<Object> items = new ArrayList<>();
            for (JsonNode child : value) items.add(graphqlInput(child, element));
            return items;
        }
        if (!value.isObject()) throw new IllegalArgumentException("GraphQL input type mismatch: " + target);
        List<Field> fields = java.util.Arrays.stream(target.getDeclaredFields())
            .filter(field -> !Modifier.isStatic(field.getModifiers()) && !field.isSynthetic()).toList();
        var constructor = java.util.Arrays.stream(target.getConstructors())
            .filter(candidate -> candidate.getParameterCount() == fields.size()).findFirst()
            .orElseThrow(() -> new IllegalArgumentException("GraphQL input constructor missing: " + target));
        Object[] arguments = new Object[fields.size()];
        for (int index = 0; index < fields.size(); index++) {
            Field field = fields.get(index);
            JsonNode child = value.get(field.getName());
            if (child == null && field.getType().getName().equals("com.apollographql.apollo.api.Optional")) {
                arguments[index] = field.getType().getMethod("absent").invoke(null);
            } else if (child == null) {
                throw new IllegalArgumentException("GraphQL input field missing: " + target + "." + field.getName());
            } else {
                arguments[index] = graphqlInput(child, field.getGenericType());
            }
        }
        return constructor.newInstance(arguments);
    }

    private static JsonNode graphqlOutput(Object value, JsonNode expected) throws Exception {
        return graphqlOutput(value, expected, null);
    }

    private static JsonNode graphqlOutput(Object value, JsonNode expected, Object fragmentValue) throws Exception {
        if (value == null) return JSON.nullNode();
        if (expected.isNull()) return JSON.valueToTree(value);
        if (expected.isArray()) {
            ArrayNode items = JSON.createArrayNode();
            int index = 0;
            List<?> fragmentItems = fragmentValue instanceof List<?> list ? list : null;
            for (Object item : (List<?>) value) {
                Object fragmentItem = fragmentItems == null ? null : fragmentItems.get(index);
                items.add(graphqlOutput(item, expected.get(index++), fragmentItem));
            }
            return items;
        }
        if (!expected.isObject()) return JSON.valueToTree(value);
        ObjectNode result = JSON.createObjectNode();
        for (var entry = expected.fields(); entry.hasNext();) {
            var field = entry.next();
            String name = field.getKey();
            Method getter;
            try {
                getter = value.getClass().getMethod("get" + Character.toUpperCase(name.charAt(0)) + name.substring(1));
            } catch (NoSuchMethodException missing) {
                if (fragmentValue != null) {
                    Method fragmentGetter = findGetter(fragmentValue.getClass(), "get"
                        + Character.toUpperCase(name.charAt(0)) + name.substring(1));
                    if (fragmentGetter != null) {
                        result.set(name, graphqlOutput(fragmentGetter.invoke(fragmentValue), field.getValue()));
                        continue;
                    }
                }
                String typename = expected.path("__typename").asText();
                Method fragment;
                if (!typename.isEmpty()) {
                    try {
                        fragment = value.getClass().getMethod("getOn" + typename);
                    } catch (NoSuchMethodException absent) {
                        fragment = findFragment(value, name);
                    }
                } else {
                    fragment = findFragment(value, name);
                }
                Object selected = fragment.invoke(value);
                Method selectedGetter = selected.getClass().getMethod("get"
                    + Character.toUpperCase(name.charAt(0)) + name.substring(1));
                result.set(name, graphqlOutput(selectedGetter.invoke(selected), field.getValue()));
                continue;
            }
            Object nestedFragment = null;
            if (field.getValue().isContainerNode()) {
                String typename = expected.path("__typename").asText();
                if (!typename.isEmpty()) {
                    Method fragmentGetter = findGetter(value.getClass(), "getOn" + typename);
                    if (fragmentGetter != null) {
                        Object selected = fragmentGetter.invoke(value);
                        if (selected != null) {
                            Method nestedGetter = findGetter(selected.getClass(), getter.getName());
                            if (nestedGetter != null) nestedFragment = nestedGetter.invoke(selected);
                        }
                    }
                }
            }
            result.set(name, graphqlOutput(getter.invoke(value), field.getValue(), nestedFragment));
        }
        return result;
    }

    private static Method findGetter(Class<?> type, String name) {
        try {
            return type.getMethod(name);
        } catch (NoSuchMethodException absent) {
            return null;
        }
    }

    private static Method findFragment(Object value, String field) throws NoSuchMethodException {
        String getter = "get" + Character.toUpperCase(field.charAt(0)) + field.substring(1);
        List<Method> matches = java.util.Arrays.stream(value.getClass().getMethods())
            .filter(method -> method.getParameterCount() == 0 && method.getName().startsWith("get")
                && method.getReturnType().getName().startsWith(value.getClass().getPackageName()))
            .filter(method -> java.util.Arrays.stream(method.getReturnType().getMethods())
                .anyMatch(candidate -> candidate.getName().equals(getter) && candidate.getParameterCount() == 0))
            .toList();
        if (matches.size() != 1) throw new NoSuchMethodException(value.getClass().getName() + "." + getter
            + " via fragment (found " + matches.size() + ")");
        return matches.get(0);
    }

    private static Method findMethod(Class<?> type, String name) {
        Method found = null;
        for (Method method : type.getMethods()) {
            if (method.getName().equals(name) && CompletableFuture.class.isAssignableFrom(method.getReturnType())) {
                if (found != null) {
                    throw new IllegalArgumentException("Ambiguous SDK method: " + type.getName() + "." + name);
                }
                found = method;
            }
        }
        return found;
    }

    private static String key(String name) {
        return name.replaceAll("[^A-Za-z0-9]", "").toLowerCase(java.util.Locale.ROOT);
    }

    private static Target findTarget(Object sdk, String surface, String methodName) throws Exception {
        List<Target> matches = new ArrayList<>();
        for (Field field : sdk.getClass().getFields()) {
            Method method = findMethod(field.getType(), methodName);
            if (method != null) {
                matches.add(new Target(key(field.getName()), field.get(sdk), method));
            }
        }
        for (Method accessor : sdk.getClass().getMethods()) {
            if (!accessor.getName().startsWith("get") || accessor.getParameterCount() != 0) {
                continue;
            }
            Method method = findMethod(accessor.getReturnType(), methodName);
            if (method != null) {
                String name = key(accessor.getName().substring(3));
                if (matches.stream().noneMatch(match -> match.name().equals(name) && match.method().equals(method))) {
                    matches.add(new Target(name, accessor.invoke(sdk), method));
                }
            }
        }
        List<Target> preferred = matches.stream().filter(target -> target.name().equals(key(surface))).toList();
        List<Target> selected = preferred.isEmpty() ? matches : preferred;
        if (selected.size() != 1) {
            throw new IllegalArgumentException("Expected one SDK method for " + surface + ":" + methodName
                + "; found " + selected.stream().map(Target::name).toList());
        }
        return selected.get(0);
    }

    private static Object[] arguments(Method method, JsonNode testCase) throws Exception {
        Map<String, JsonNode> specParameters = new HashMap<>();
        Map<String, String> headerNames = new HashMap<>();
        for (JsonNode parameter : testCase.get("parameters")) {
            String name = parameter.get("name").asText();
            specParameters.put(key(name), parameter.get("value"));
            if (parameter.get("in").asText().equals("header")) {
                headerNames.put(key(name), name);
            }
        }
        Set<String> requestParameters = new HashSet<>(specParameters.keySet());
        if (testCase.path("hasRequestBody").asBoolean()) {
            requestParameters.add(key("body"));
        }
        List<Object> values = new ArrayList<>();
        Class<?> requestOptionsClass = null;
        for (Parameter parameter : method.getParameters()) {
            if (parameter.getName().equals("requestOptions")) {
                requestOptionsClass = parameter.getType();
            }
        }
        if (requestOptionsClass == null) {
            throw new IllegalArgumentException("SDK method has no requestOptions parameter: " + method);
        }
        Object options = requestOptionsClass.getConstructor().newInstance();
        Method addHeader = requestOptionsClass.getMethod("addHeader", String.class, String.class);
        addHeader.invoke(options, "X-Contract-Case-Id", testCase.get("id").asText());
        for (Parameter parameter : method.getParameters()) {
            String name = parameter.getName();
            Class<?> type = parameter.getType();
            if (name.equals("accessToken")) {
                values.add(null);
            } else if (type == requestOptionsClass) {
                values.add(options);
            } else if (!requestParameters.contains(key(name))) {
                throw new IllegalArgumentException("SDK parameter not found in OpenAPI request: "
                    + method.getName() + "." + name + " (" + testCase.get("id").asText() + ")");
            } else if (name.equals("body")) {
                if (testCase.get("body").isNull()) {
                    values.add(null);
                    continue;
                }
                if (type == byte[].class || type == InputStream.class) {
                    JsonNode encoded = testCase.get("body").get("dataBase64");
                    if (encoded == null || !encoded.isTextual()) {
                        throw new IllegalArgumentException("Binary request body requires dataBase64: " + method);
                    }
                    byte[] bytes = Base64.getDecoder().decode(encoded.asText());
                    values.add(type == InputStream.class ? new ByteArrayInputStream(bytes) : bytes);
                    continue;
                }
                Method factory = type.getMethod("createFromDiscriminatorValue", com.microsoft.kiota.serialization.ParseNode.class);
                var node = new JsonParseNode(JsonParser.parseString(testCase.get("body").toString()));
                Parsable body = node.getObjectValue(parseNode -> {
                    try {
                        return (Parsable) factory.invoke(null, parseNode);
                    } catch (ReflectiveOperationException error) {
                        throw new IllegalArgumentException(error);
                    }
                });
                validateRequestFields(body);
                values.add(body);
            } else {
                JsonNode value = specParameters.remove(key(name));
                if (value == null) {
                    throw new IllegalArgumentException("Spec parameter missing for " + method.getName() + "." + name);
                }
                if (type == String.class) {
                    values.add(value.asText());
                } else if (type == Integer.class) {
                    values.add(value.asInt());
                } else if (type == Boolean.class || type == boolean.class) {
                    values.add(value.asBoolean());
                } else if (type == String[].class) {
                    List<String> items = new ArrayList<>();
                    if (value.isArray()) {
                        value.forEach(item -> items.add(item.asText()));
                    } else {
                        items.add(value.asText());
                    }
                    values.add(items.toArray(String[]::new));
                } else if (type.isEnum() && ValuedEnum.class.isAssignableFrom(type)) {
                    Object match = null;
                    for (Object constant : type.getEnumConstants()) {
                        if (((ValuedEnum) constant).getValue().equals(value.asText())) {
                            match = constant;
                            break;
                        }
                    }
                    if (match == null) {
                        throw new IllegalArgumentException("Unknown SDK parameter value: " + method.getName()
                            + "." + name + "=" + value.asText());
                    }
                    values.add(match);
                } else {
                    throw new IllegalArgumentException("Unsupported SDK parameter type: " + type);
                }
            }
        }
        for (String name : headerNames.values()) {
            JsonNode value = specParameters.remove(key(name));
                if (value != null && !(name.equalsIgnoreCase("Content-Type")
                    && "multipart/form-data".equals(testCase.path("body").path("mediaType").asText()))) {
                addHeader.invoke(options, name, value.asText());
            }
        }
        if (!specParameters.isEmpty()) {
            throw new IllegalArgumentException("Unmapped spec parameters: " + specParameters.keySet());
        }
        return values.toArray();
    }

    private static void validateRequestFields(Parsable body) throws Exception {
        try (var writer = new JsonSerializationWriter()) {
            writer.setOnBeforeObjectSerialization(value -> {
                if (value instanceof AdditionalDataHolder holder && !holder.getAdditionalData().isEmpty()) {
                    throw new IllegalArgumentException("Request fields missing from SDK model "
                        + value.getClass().getName() + ": " + holder.getAdditionalData().keySet());
                }
            });
            writer.writeObjectValue(null, body);
        }
    }

    private static JsonNode serialize(Object response) throws Exception {
        if (!(response instanceof Parsable model)) {
            throw new IllegalArgumentException("Unexpected SDK response type: " + response.getClass());
        }
        try (var writer = new JsonSerializationWriter()) {
            writer.setOnBeforeObjectSerialization(value -> {
                if (value instanceof AdditionalDataHolder holder) {
                    holder.getAdditionalData().clear();
                }
            });
            writer.writeObjectValue(null, model);
            return JSON.readTree(writer.getSerializedContent());
        }
    }
}
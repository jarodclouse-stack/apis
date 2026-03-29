
// USDA Carb Classifier - carbClassifier.js

const API_KEY = process.env.USDA_API_KEY || '';

async function searchFood(query) {
    const url = `https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${API_KEY}&query=${encodeURIComponent(query)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error("USDA API request failed");
    const data = await res.json();
    return data.foods || [];
}

function extractCarbData(food) {
    let carbs = 0;
    let sugars = 0;
    let fiber = 0;

    for (const nutrient of food.foodNutrients || []) {
        switch (nutrient.nutrientName.toLowerCase()) {
            case "carbohydrate, by difference":
            case "carbohydrates":
            case "total carbohydrate":
                carbs = nutrient.value;
                break;
            case "sugars, total including nleal":
            case "sugars, total":
            case "total sugars":
                sugars = nutrient.value;
                break;
            case "fiber, total dietary":
            case "dietary fiber":
            case "fiber":
                fiber = nutrient.value;
                break;
        }
    }
    return { carbs, sugars, fiber };
}

function classifyCarbohydrate(carbs, sugars, fiber) {
    if (carbs <= 0) return "unknown";
    const sugarRatio = sugars / carbs;
    const fiberRatio = fiber / carbs;

    if (sugarRatio >= 0.40 && fiberRatio < 0.10) return "simple";
    if (fiberRatio >= 0.15 || sugarRatio <= 0.20) return "complex";
    return "mixed";
}

async function classifyFood(query) {
    const foods = await searchFood(query);
    if (foods.length === 0) return { error: "No foods found for that search term." };

    const food = foods[0];
    const nutrientData = extractCarbData(food);
    const classification = classifyCarbohydrate(nutrientData.carbs, nutrientData.sugars, nutrientData.fiber);

    return {
        foodName: food.description,
        nutrients: nutrientData,
        classification
    };
}

module.exports = { classifyFood };
